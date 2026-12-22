//! Failover: what an error means, the holds ledger and its file, recent health, and the backup's parity, against the
//! JavaScript's own answers. The content filter is here too.

mod common;

use std::{
    collections::HashMap,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
};

use bk_base::{Json, Map, Value, json::number};
use bk_models::content_filter::{content_filter_error, is_content_filter_error};
use bk_models::failover::{
    HealthRules, ModelHealth, ModelHolds, Needs, capability_parity, has_images, health_failure, hold_ends, hold_key, hold_kind_of, is_request_too_large,
    normalize_backup, same_choice, turn_needs,
};
use common::{Answer, replay, undefined};

const T0: i64 = 1_796_472_000_000;
const H: i64 = 3_600_000;

struct Ledger {
    holds: ModelHolds,
    now: i64,
    changes: Arc<AtomicUsize>,
}

struct Health {
    health: ModelHealth,
}

fn some(value: impl Into<Value>) -> Answer {
    Ok(Some(value.into()))
}

fn plain(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(plain).collect()),
        other if undefined(other) => Value::Null,
        other => other.clone(),
    }
}

fn each(value: &Value, work: impl Fn(&Value) -> Value) -> Answer {
    some(value.as_array().map(|items| items.iter().map(work).collect::<Vec<_>>()).unwrap_or_default())
}

fn said<T: Into<Value>>(result: bk_base::Result<T>) -> Answer {
    result.map(|value| Some(value.into())).map_err(|error| error.message().to_owned())
}

#[test]
fn the_javascript_answers_are_ours() {
    let folder = tempfile::tempdir().expect("a folder");
    let tmp = folder.path().to_string_lossy().into_owned();
    let mut ledgers: HashMap<String, Ledger> = HashMap::new();
    let mut healths: HashMap<String, Health> = HashMap::new();
    let steps = replay("failover", |step| {
        let arg = |at: usize| step.args.get(at).map_or(Value::Null, plain);
        let path = |at: usize| arg(at).as_str().unwrap_or_default().replace("$tmp", &tmp);
        let name = step.args.first().and_then(|value| value.get("$obj")).and_then(Value::as_str).unwrap_or_default().to_owned();
        match step.call {
            "contentFilter" => each(&arg(0), |error| Value::Bool(is_content_filter_error(error))),
            "filterError" => {
                let error = content_filter_error(arg(0).as_str());
                let mut out = Map::new();
                out.insert("message".into(), error.message().into());
                out.insert("code".into(), error.code().map_or(Value::Null, Value::from));
                some(Value::Object(out))
            }
            "holdKind" => {
                let provider = arg(1);
                each(&arg(0), |error| hold_kind_of(error, provider.as_str()).map_or(Value::Null, Value::from))
            }
            "healthFailure" => each(&arg(0), |error| Value::Bool(health_failure(error))),
            "tooLarge" => each(&arg(0), |error| Value::Bool(is_request_too_large(error))),
            "holdKey" => each(&arg(0), |pair| Value::String(hold_key(pair[0].as_str().unwrap_or_default(), &pair[1]))),
            "same" => each(&arg(0), |pair| Value::Bool(same_choice(&pair[0], &pair[1]))),
            "backup" => each(&arg(0), |each| normalize_backup(&each[0], &each[1], each[2].at("reasoningEffort"), each[2].at("fastMode"))),
            "images" => each(&arg(0), |attachments| Value::Bool(has_images(attachments))),
            "needs" => each(&arg(0), |input| turn_needs(input.list("tools"), input.list("mcpServers"), input.get("files"), input.at("images")).to_json()),
            "parity" => each(&arg(0), |each| capability_parity(&Needs::from_json(&each[0]), &each[1], &each[2]).to_json()),
            "ends" => {
                each(&arg(0), |pair| Value::String(hold_ends(pair[0].as_f64().unwrap_or(0.0), pair[1].as_i64().unwrap_or(0), Some("America/Los_Angeles"))))
            }
            "seed" => {
                std::fs::write(path(0), arg(1).as_str().unwrap_or_default()).map_err(|error| error.to_string())?;
                Ok(None)
            }
            "seedCrowd" => {
                let count = arg(1).as_i64().unwrap_or(0);
                let holds: Vec<Value> = (0..count)
                    .map(|i| serde_json::json!({ "kind": "quota", "key": format!("model:p/m{i}"), "provider": "p", "model": format!("m{i}"), "since": T0 + (i * 7) % count, "until": T0 + 6 * H, "strikes": 1 }))
                    .collect();
                std::fs::write(path(0), serde_json::json!({ "version": 1, "holds": holds }).to_string()).map_err(|error| error.to_string())?;
                Ok(None)
            }
            "text" => some(std::fs::read_to_string(path(0)).map_or(Value::Null, Value::String)),
            "holds" => {
                let changes = Arc::new(AtomicUsize::new(0));
                let heard = Arc::clone(&changes);
                let now = arg(1).as_i64().unwrap_or(0);
                let file = arg(0).as_str().map(|_| path(0));
                let holds = ModelHolds::open(
                    file.as_deref().map(std::path::Path::new),
                    now,
                    Some(Box::new(move || {
                        heard.fetch_add(1, Ordering::SeqCst);
                    })),
                );
                ledgers.insert(step.id.unwrap_or_default().to_owned(), Ledger { holds, now, changes });
                Ok(None)
            }
            "health" => {
                let rules = arg(0);
                let base = HealthRules::default();
                let rules = HealthRules {
                    window: rules.number("window").map_or(base.window, |n| n as usize),
                    max_age_ms: rules.number("maxAgeMs").map_or(base.max_age_ms, |n| n as i64),
                    error_rate: rules.number("errorRate").unwrap_or(base.error_rate),
                    min_samples: rules.number("minSamples").map_or(base.min_samples, |n| n as usize),
                };
                healths.insert(step.id.unwrap_or_default().to_owned(), Health { health: ModelHealth::new(rules) });
                Ok(None)
            }
            "at" | "record" | "heldFor" | "list" | "succeeded" | "signedIn" | "clearQuota" | "clear" | "reload" | "changes" | "size" | "fillHolds" => {
                let Some(ledger) = ledgers.get_mut(&name) else { return Err(format!("no ledger {name}")) };
                match step.call {
                    "at" => {
                        ledger.now = arg(1).as_i64().unwrap_or(0);
                        Ok(None)
                    }
                    "record" => {
                        let options = arg(3);
                        said(
                            ledger
                                .holds
                                .record(arg(1).as_str().unwrap_or_default(), &arg(2), options.text("reason"), options.number("resetAt"), ledger.now)
                                .map(|entry| entry.unwrap_or(Value::Null)),
                        )
                    }
                    "heldFor" => some(ledger.holds.held_for(&arg(1), ledger.now).unwrap_or(Value::Null)),
                    "list" => said(ledger.holds.list(ledger.now)),
                    "succeeded" => said(ledger.holds.succeeded(&arg(1))),
                    "signedIn" => said(ledger.holds.signed_in(arg(1).as_str().unwrap_or_default())),
                    "clearQuota" => said(ledger.holds.clear_provider_quota(arg(1).as_str().unwrap_or_default())),
                    "clear" => said(ledger.holds.clear(arg(1).as_str().unwrap_or_default(), ledger.now)),
                    "reload" => {
                        ledger.holds.load(ledger.now);
                        Ok(None)
                    }
                    "changes" => some(ledger.changes.load(Ordering::SeqCst)),
                    "size" => some(ledger.holds.len()),
                    _ => {
                        for i in 0..arg(1).as_i64().unwrap_or(0) {
                            ledger.now = T0 + i;
                            let choice = serde_json::json!({ "provider": format!("p{}", i % 7), "model": format!("m{i}") });
                            ledger.holds.record("quota", &choice, None, None, ledger.now).map_err(|error| error.message().to_owned())?;
                        }
                        Ok(None)
                    }
                }
            }
            _ => {
                let Some(each) = healths.get_mut(&name) else { return Err(format!("no function {}", step.call)) };
                match step.call {
                    "healthRecord" => {
                        each.health.record(&arg(1), arg(2).as_bool().unwrap_or(false), arg(3).as_i64().unwrap_or(0));
                        Ok(None)
                    }
                    "stats" => {
                        let stats = each.health.stats(&arg(1), arg(2).as_i64().unwrap_or(0));
                        let mut out = Map::new();
                        out.insert("samples".into(), stats.samples.into());
                        out.insert("failures".into(), stats.failures.into());
                        out.insert("rate".into(), number(stats.rate));
                        some(Value::Object(out))
                    }
                    "unhealthy" => some(each.health.unhealthy(&arg(1), arg(2).as_i64().unwrap_or(0)).map_or(Value::Null, |why| why.to_json())),
                    "fillHealth" => {
                        for i in 0..arg(1).as_i64().unwrap_or(0) {
                            each.health.record(&serde_json::json!({ "provider": "p", "model": format!("m{i}") }), false, T0);
                        }
                        Ok(None)
                    }
                    "runHealth" => {
                        for i in 0..arg(2).as_i64().unwrap_or(0) {
                            each.health.record(&arg(1), i % 3 == 0, arg(3).as_i64().unwrap_or(0) + i);
                        }
                        Ok(None)
                    }
                    "healthSize" => some(each.health.models()),
                    other => Err(format!("no function {other}")),
                }
            }
        }
    });
    assert!(steps > 100, "{steps} steps");
}
