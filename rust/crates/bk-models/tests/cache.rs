//! Prompt cache windows: the transitions, the tracker over its in-memory store, and the reports, against the JavaScript's own answers.

mod common;

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex},
};

use bk_base::{Json, Map, Value, js, json::number};
use bk_models::cache_windows::ProviderCache;
use bk_models::cache_windows::{
    BreakAsk, CacheRequest, CacheRow, CacheWindowTracker, FollowUpAsk, MemoryCacheStore, ReportAsk, Scope, StateAsk, TtlAsk, WarmingAsk,
    classify_provider_cache, compute_cache_window_row, format_cache_row, is_same_model_family, meter_cache_text, state_from_row, tool_set_hash,
};
use bk_models::usage::{CacheAsk, CacheSummary, CacheUsage};
use common::{Answer, replay, text, undefined};

/// What the generator's clock said: after every row, so a request with no time gets the same one on both sides.
const T0: i64 = 1_796_472_000_000;
const NOW: i64 = 1_796_471_999_999 + 50_000 * 60_000 + 1;

type Tracker = CacheWindowTracker<MemoryCacheStore>;
/// A tracker and the lines it logged.
type Logged = (Tracker, Arc<Mutex<Vec<String>>>);

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

fn ttl_of(value: &Value) -> TtlAsk {
    match value.as_object().and_then(|fields| fields.get("ttlRequestedMs")) {
        None => TtlAsk::Unset,
        Some(Value::Null) => TtlAsk::Null,
        Some(other) => other.as_f64().map_or(TtlAsk::Unset, TtlAsk::Ms),
    }
}

/// `{ ...base, ...changes }`.
fn merged(mut base: Value, changes: &Value) -> Value {
    if let (Some(fields), Some(changes)) = (base.as_object_mut(), changes.as_object()) {
        for (key, value) in changes {
            fields.insert(key.clone(), value.clone());
        }
    }
    base
}

/// The request the generator's `req()` makes, with what differs.
fn request_with(changes: &Value) -> Value {
    merged(
        serde_json::json!({ "chatId": "c1", "sessionId": "s1", "runId": "r1", "provider": "claude", "model": "claude-opus-5-5", "harness": "botkins", "at": T0, "inputTokens": 100, "readTokens": 0, "writeTokens": 0 }),
        changes,
    )
}

/// The row the generator's `row()` makes, with what differs; none stays none.
fn cache_row(changes: &Value) -> Option<CacheRow> {
    changes.is_object().then(|| {
        CacheRow::from_json(&merged(
            serde_json::json!({
                "chat_id": "c1", "session_id": "s1", "run_id": "r0", "provider": "claude", "model": "claude-opus-5-5", "harness": "botkins", "at": T0 - 60_000, "ttl_requested_ms": 3_600_000,
                "ttl_observed": "1h", "write_tokens": 0, "write_1h_tokens": 0, "read_tokens": 10, "input_tokens": 5, "expires_at": T0 + 30 * 60_000, "event_kind": "request",
                "break_reason": null, "cold_miss": 0, "ttl_mismatch": 0, "estimated": 0, "tool_set_hash": null, "scope": "main"
            }),
            changes,
        ))
    })
}

fn state_ask(options: &Value) -> StateAsk {
    StateAsk {
        now: options.number("now").map_or(NOW, |now| now as i64),
        cold_misses: options.number("coldMisses").unwrap_or(0.0) as i64,
        session_mismatch: options.yes("sessionMismatch"),
    }
}

fn usage_json(usage: &CacheUsage) -> Value {
    let by_chat = usage
        .by_chat
        .iter()
        .map(|(id, each)| {
            let mut fields = Map::new();
            fields.insert("cache".into(), each.cache.clone());
            fields.insert("coldMisses".into(), number(each.cold_misses));
            fields.insert("ttlMismatch".into(), each.ttl_mismatch.into());
            fields.insert("ttlMismatchCount".into(), number(each.ttl_mismatch_count));
            fields.insert("requests".into(), number(each.requests));
            fields.insert("breaks".into(), number(each.breaks));
            Value::Array(vec![Value::String(id.clone()), Value::Object(fields)])
        })
        .collect();
    let mut out = Map::new();
    out.insert("coldMisses".into(), number(usage.cold_misses));
    out.insert("ttlMismatchSessions".into(), number(usage.ttl_mismatch_sessions));
    out.insert("ttlMismatches".into(), Value::Array(usage.ttl_mismatches.clone()));
    out.insert("byChat".into(), Value::Array(by_chat));
    Value::Object(out)
}

/// A row as its values in order: the keys are checked once, by `format` and the first `record`.
fn values(row: &Value) -> Value {
    match row {
        Value::Object(fields) => Value::Array(fields.values().cloned().collect()),
        other => other.clone(),
    }
}

fn compact(mut done: Value) -> Value {
    for key in ["breakRow", "row"] {
        if let Some(row) = done.get_mut(key) {
            *row = values(row);
        }
    }
    done
}

fn compact_report(mut report: Value) -> Value {
    if let Some(Value::Array(rows)) = report.get_mut("rows") {
        for row in rows {
            *row = values(row);
        }
    }
    report
}

fn strings(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(js::string).collect()).unwrap_or_default()
}

#[test]
fn the_javascript_answers_are_ours() {
    let mut trackers: HashMap<String, Logged> = HashMap::new();
    let steps = replay("cache", |step| {
        let arg = |at: usize| step.args.get(at).cloned().unwrap_or(Value::Null);
        match step.call {
            "tracker" => {
                let logs = Arc::new(Mutex::new(Vec::new()));
                let heard = Arc::clone(&logs);
                let tracker = CacheWindowTracker::new(MemoryCacheStore::new(), move |line: &str| {
                    if let Ok(mut lines) = heard.lock() {
                        lines.push(line.to_owned());
                    }
                });
                trackers.insert(step.id.unwrap_or_default().to_owned(), (tracker, logs));
                Ok(None)
            }
            "family" => some(
                arg(0)
                    .as_array()
                    .map(|pairs| pairs.iter().map(|pair| Value::Bool(is_same_model_family(&text(&pair[0]), &text(&pair[1])))).collect::<Vec<_>>())
                    .unwrap_or_default(),
            ),
            "classify" => some(
                arg(0)
                    .as_array()
                    .map(|asks| {
                        asks.iter()
                            .map(|each| {
                                let word = |key: &str| text(each.at(key));
                                let (provider, model, harness, api) = (word("provider"), word("model"), word("harness"), word("api"));
                                let retention = each.text("cacheRetention");
                                let policy = classify_provider_cache(ProviderCache {
                                    provider: &provider,
                                    model: &model,
                                    harness: &harness,
                                    api: &api,
                                    cache_retention: retention,
                                    ttl_requested: ttl_of(each),
                                });
                                let mut fields = Map::new();
                                fields.insert("mode".into(), policy.mode.into());
                                fields.insert("ttlRequestedMs".into(), policy.ttl_requested_ms.map_or(Value::Null, Value::from));
                                fields.insert("estimated".into(), policy.estimated.into());
                                fields.insert("estTtlMs".into(), policy.est_ttl_ms.map_or(Value::Null, Value::from));
                                Value::Object(fields)
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            ),
            "hash" => some(
                arg(0)
                    .as_array()
                    .map(|asks| {
                        asks.iter()
                            .map(|each| {
                                let missing = |key: &str| each.is_null() || undefined(each) || !each.has(key);
                                if each.is_object() && missing("tools") && missing("mcpServers") && missing("skills") {
                                    return Value::Null;
                                }
                                tool_set_hash(each.at("tools"), each.at("mcpServers"), each.at("skills")).map_or(Value::Null, Value::String)
                            })
                            .collect::<Vec<_>>()
                    })
                    .unwrap_or_default(),
            ),
            "compute" => {
                let input = CacheRequest::from_json(&request_with(&arg(0)));
                let scope = if arg(0).text("scope") == Some("aux") { Scope::Aux } else { Scope::Main };
                let options = arg(2);
                let prev = cache_row(&arg(1));
                some(compact(compute_cache_window_row(&input, scope, prev.as_ref(), options.yes("hasSessionMismatch"), NOW).to_json()))
            }
            "format" => {
                some(arg(0).as_array().map(|rows| rows.iter().filter_map(cache_row).map(|row| format_cache_row(&row)).collect::<Vec<_>>()).unwrap_or_default())
            }
            "state" => some(
                arg(0)
                    .as_array()
                    .map(|cases| cases.iter().map(|each| state_from_row(cache_row(&each[0]).as_ref(), state_ask(&each[1]))).collect::<Vec<_>>())
                    .unwrap_or_default(),
            ),
            "meter" => some(
                arg(0)
                    .as_array()
                    .map(|cases| cases.iter().map(|each| Value::String(meter_cache_text(&each[0], each[1].as_i64().unwrap_or(NOW)))).collect::<Vec<_>>())
                    .unwrap_or_default(),
            ),
            other => {
                let name = step.args.first().and_then(|value| value.get("$obj")).and_then(Value::as_str).unwrap_or_default().to_owned();
                let Some((tracker, logs)) = trackers.get_mut(&name) else { return Err(format!("no tracker {name} for {other}")) };
                match other {
                    "record" | "recordWhole" => {
                        let include_state = !(arg(2).is_object() && arg(2).at("includeState") == &Value::Bool(false));
                        let input = arg(1);
                        if !input.is_object() || !bk_base::json::truthy(input.at("chatId")) {
                            return some(Value::Null);
                        }
                        let done =
                            tracker.record_request(&CacheRequest::from_json(&input), include_state, NOW).map_or(Value::Null, |recorded| recorded.to_json());
                        some(if other == "record" { compact(done) } else { done })
                    }
                    "batch" | "bulk" => {
                        let requests: Vec<CacheRequest> = if other == "bulk" {
                            (0..arg(1).as_u64().unwrap_or(0))
                                .map(|i| {
                                    let mut fields = Map::new();
                                    fields.insert("chatId".into(), "L".into());
                                    fields.insert("sessionId".into(), "s1".into());
                                    fields.insert("provider".into(), "claude".into());
                                    fields.insert("model".into(), if i % 7 == 0 { "claude-haiku-4-5" } else { "claude-opus-5-5" }.into());
                                    fields.insert("harness".into(), "botkins".into());
                                    fields.insert("inputTokens".into(), 100.into());
                                    fields.insert("at".into(), Value::from(1_796_472_000_000_i64 + i as i64 * 600_000));
                                    fields.insert("runId".into(), format!("q{i}").into());
                                    fields.insert("readTokens".into(), 0.into());
                                    fields.insert("writeTokens".into(), (if i % 3 == 0 { 5 } else { 0 }).into());
                                    fields.insert("scope".into(), if i % 7 == 0 { "aux" } else { "main" }.into());
                                    CacheRequest::from_json(&Value::Object(fields))
                                })
                                .collect()
                        } else {
                            arg(1).as_array().map(|items| items.iter().map(CacheRequest::from_json).collect()).unwrap_or_default()
                        };
                        let state = tracker.record_batch(&requests, NOW);
                        if other == "bulk" { some(requests.len() as u64) } else { some(state.unwrap_or(Value::Null)) }
                    }
                    "break" => {
                        let ask = arg(1);
                        let text_or_none = |key: &str| ask.text(key).map(str::to_owned);
                        let reason = ask.text("reason").unwrap_or_default().to_owned();
                        let request = BreakAsk {
                            chat_id: text(ask.at("chatId")),
                            session_id: text_or_none("sessionId"),
                            run_id: text(ask.at("runId")),
                            provider: text_or_none("provider"),
                            model: text_or_none("model"),
                            harness: text_or_none("harness"),
                            reason,
                            at: ask.number("at"),
                            tool_set_hash: text_or_none("toolSetHash"),
                        };
                        some(tracker.record_break(&request, NOW).unwrap_or(Value::Null))
                    }
                    "chatState" => some(tracker.chat_state(arg(1).as_str().unwrap_or_default(), arg(2).as_i64().unwrap_or(NOW))),
                    "report" | "reportWhole" => {
                        let ask = arg(2);
                        let report = ReportAsk {
                            title: ask.text("title").unwrap_or_default().to_owned(),
                            bot_id: ask.text("botId").unwrap_or_default().to_owned(),
                            bot_name: ask.text("botName").unwrap_or_default().to_owned(),
                            limit: if ask.has("limit") { ask.number("limit") } else { Some(100.0) },
                            now: ask.number("now").map_or(NOW, |now| now as i64),
                        };
                        let done = tracker.chat_report(arg(1).as_str().unwrap_or_default(), &report);
                        some(if other == "report" { compact_report(done) } else { done })
                    }
                    "summary" => {
                        let ask = arg(1);
                        let titles = ask
                            .list("chatTitles")
                            .iter()
                            .filter_map(|pair| Some((pair.get(0)?.as_str()?.to_owned(), pair.get(1)?.as_str()?.to_owned())))
                            .collect();
                        let ids: Option<HashSet<String>> = ask.has("chatIds").then(|| strings(ask.at("chatIds")).into_iter().collect());
                        let usage = tracker.usage_summary(&CacheAsk {
                            from_ms: ask.number("fromMs").unwrap_or(0.0) as i64,
                            to_ms: ask.number("toMs").unwrap_or(0.0) as i64,
                            chat_ids: ids,
                            harness: ask.text("harness").map(str::to_owned),
                            chat_titles: titles,
                            now: ask.number("now").map_or(NOW, |now| now as i64),
                        });
                        some(usage_json(&usage))
                    }
                    "preview" => {
                        let ask = arg(2);
                        let live = ask.has("live").then(|| ask.at("live").clone());
                        some(
                            tracker
                                .preview_follow_up(
                                    &FollowUpAsk {
                                        chat_id: arg(1).as_str().unwrap_or_default(),
                                        session_id: ask.text("sessionId"),
                                        tool_set_hash: ask.text("toolSetHash"),
                                        provider: ask.text("provider").unwrap_or_default(),
                                        model: ask.text("model").unwrap_or_default(),
                                        live: live.as_ref(),
                                    },
                                    arg(3).as_i64().unwrap_or(NOW),
                                )
                                .unwrap_or(Value::Null),
                        )
                    }
                    "warming" => {
                        let ask = arg(1);
                        let num = |key: &str| ask.number(key).unwrap_or(0.0);
                        let request = WarmingAsk {
                            chat_id: text(ask.at("chatId")),
                            session_id: text(ask.at("sessionId")),
                            model: text(ask.at("model")),
                            at: ask.number("at").unwrap_or(f64::NAN),
                            read_tokens: num("readTokens"),
                            write_tokens: num("writeTokens"),
                            write_1h_tokens: num("write1hTokens"),
                            input_tokens: num("inputTokens"),
                        };
                        some(tracker.record_warming(&request, NOW).unwrap_or(Value::Null))
                    }
                    "prune" => some(tracker.prune_before(arg(1).as_f64().unwrap_or(f64::NAN), None) as u64),
                    "logs" => some(logs.lock().map(|lines| lines.iter().cloned().map(Value::String).collect::<Vec<_>>()).unwrap_or_default()),
                    other => Err(format!("no function {other}")),
                }
            }
        }
    });
    assert!(steps > 100, "{steps} steps");
}
