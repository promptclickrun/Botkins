//! Decision models and the ledger of their calls, against the JavaScript's own answers.

mod common;

use std::{collections::HashMap, sync::Mutex, time::Duration};

use bk_base::{Json, Map, Value, json::number};
use bk_models::decision_savings::{
    Avoided, AvoidedAsk, CallOptions, avoided_turn, decision_api_cost, decision_call, decision_calls_between, decision_summary, mark_avoided, saving_of,
    store_decision_call, surface_of, turn_tokens,
};
use bk_models::decisions::{
    Answer, Ask, DecisionFetch, DecisionReply, Endpoint, FetchFailure, RoutingScene, decide, decision_endpoint, decision_model_field, gate_field,
    gate_questions, gate_state, is_decision_model, percent, routed_trace, routing_field, routing_of, routing_questions, routing_state, routing_verdict,
    wake_questions, wake_state,
};
use bk_models::pricer;
use bk_state::{Doc, Run, State};
use common::{Answer as Reply, Ctx, brief, replay};

const NOW: i64 = 1_796_472_000_000;
const DAY: i64 = 86_400_000;

fn some(value: impl Into<Value>) -> Reply {
    Ok(Some(value.into()))
}

fn said<T: Into<Value>>(result: bk_base::Result<Option<T>>) -> Reply {
    result.map(|value| Some(value.map_or(Value::Null, Into::into))).map_err(|error| error.message().to_owned())
}

fn nullable(value: Option<f64>) -> Value {
    value.map_or(Value::Null, number)
}

/// What the generator's fake network answers, and what it was sent.
struct Fake {
    reply: Value,
    sent: Mutex<Vec<Value>>,
}

impl DecisionFetch for Fake {
    async fn post(&self, url: &str, headers: &Map, body: &str, _timeout: Duration) -> Result<DecisionReply, FetchFailure> {
        let mut seen = Map::new();
        seen.insert("url".into(), url.into());
        seen.insert("headers".into(), Value::Object(headers.clone()));
        seen.insert("body".into(), serde_json::from_str(body).expect("the body is JSON"));
        if let Ok(mut sent) = self.sent.lock() {
            sent.push(Value::Object(seen));
        }
        match self.reply.text("fail") {
            Some("timeout") => return Err(FetchFailure::Timeout),
            Some(_) => return Err(FetchFailure::Network(self.reply.text("cause").or(self.reply.text("message")).unwrap_or("fetch failed").to_owned())),
            None => {}
        }
        let body = match self.reply.text("text") {
            Some(text) => serde_json::from_str(text).ok(),
            None => Some(self.reply.at("body").clone()),
        };
        Ok(DecisionReply { status: self.reply.number("status").unwrap_or(200.0) as u16, body })
    }
}

fn endpoint_of(value: &Value) -> Endpoint {
    Endpoint { url: value.text("url").unwrap_or_default().to_owned(), headers: value.get("headers").cloned(), secrets: value.get("secrets").cloned() }
}

fn decided(descriptor: &Value) -> Value {
    let key = "sk-secret-key-1234";
    let default_endpoint =
        serde_json::json!({ "url": "https://openrouter.ai/api/alpha/decisions", "headers": { "authorization": format!("Bearer {key}") }, "secrets": [key] });
    let default_questions = serde_json::json!({ "agent": { "type": "choice", "instructions": "Who?", "criteria": { "coordinator": "c", "glory": "g", "sentinel": "s" } }, "needs_planning": { "type": "boolean", "instructions": "Plan?" } });
    let given = descriptor.get("endpoint").unwrap_or(&default_endpoint);
    let endpoint = if given.as_str() == Some("none") { Endpoint { url: String::new(), headers: None, secrets: None } } else { endpoint_of(given) };
    let questions = descriptor.get("questions").unwrap_or(&default_questions);
    let state = if descriptor.has("state") { descriptor.at("state").clone() } else { serde_json::json!({ "message": "hi" }) };
    let model = descriptor.text("model").unwrap_or("microsoft/microsoft-decision-1.1");
    let timeout = Duration::from_millis(descriptor.number("timeoutMs").unwrap_or(4000.0) as u64);
    let fake = Fake { reply: descriptor.at("reply").clone(), sent: Mutex::new(Vec::new()) };
    let step = descriptor.at("reply").number("step").unwrap_or(150.0) as i64;
    let clock = std::cell::Cell::new(1000_i64);
    let now = || {
        clock.set(clock.get() + step);
        clock.get()
    };
    let runtime = tokio::runtime::Builder::new_current_thread().build().expect("a runtime");
    let result = runtime.block_on(decide(&fake, Ask { endpoint: &endpoint, model, state: &state, questions, timeout }, &now));
    let mut out = Map::new();
    match result {
        Ok(done) => {
            out.insert("out".into(), done.to_json());
        }
        Err(error) => {
            out.insert("error".into(), error.message().into());
            out.insert("code".into(), error.code().map_or(Value::Null, Value::from));
        }
    }
    if descriptor.yes("echo") {
        out.insert("sent".into(), Value::Array(fake.sent.lock().map(|sent| sent.clone()).unwrap_or_default()));
    }
    Value::Object(out)
}

fn answers_of(value: &Value) -> indexmap::IndexMap<String, Answer> {
    let mut out = indexmap::IndexMap::new();
    for (key, each) in value.as_object().into_iter().flatten() {
        let answer = if each.text("type") == Some("choice") {
            Answer::Choice {
                choice: each.text("choice").unwrap_or_default().to_owned(),
                probabilities: each
                    .at("probabilities")
                    .as_object()
                    .into_iter()
                    .flatten()
                    .map(|(option, p)| (option.clone(), p.as_f64().unwrap_or(0.0)))
                    .collect(),
                confidence: each.number("confidence").unwrap_or(0.0),
                margin: each.number("margin").unwrap_or(0.0),
            }
        } else {
            Answer::Noul { p: each.number("p").unwrap_or(0.0) }
        };
        out.insert(key.clone(), answer);
    }
    out
}

fn list_of(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or_default()
}

fn avoided_of(value: &Value) -> Avoided {
    let basis = match value.text("basis") {
        Some("observed") => "observed",
        Some("router") => "router",
        _ => "baseline",
    };
    Avoided {
        tokens: value.number("tokens").unwrap_or(0.0),
        api_cost: value.number("apiCost"),
        basis,
        samples: value.number("samples").unwrap_or(0.0) as usize,
        model: value.text("model").map(str::to_owned),
        provider: value.text("provider").map(str::to_owned),
    }
}

fn avoided_json(avoided: &Avoided) -> Value {
    let mut out = Map::new();
    out.insert("tokens".into(), number(avoided.tokens));
    out.insert("apiCost".into(), nullable(avoided.api_cost));
    out.insert("basis".into(), avoided.basis.into());
    out.insert("samples".into(), avoided.samples.into());
    out.insert("model".into(), avoided.model.clone().map_or(Value::Null, Value::from));
    if let Some(provider) = &avoided.provider {
        out.insert("provider".into(), provider.clone().into());
    }
    Value::Object(out)
}

#[test]
fn the_javascript_answers_are_ours() {
    let mut states: HashMap<String, State> = HashMap::new();
    let mut ctx = Ctx::default();
    let steps = replay("decisions", |step| {
        // JavaScript's `undefined` is what the golden marks as `{ "$undefined": 1 }`; here it is null, which every function reads the same.
        fn plain(value: &Value) -> Value {
            match value {
                Value::Array(items) => Value::Array(items.iter().map(plain).collect()),
                other if common::undefined(other) => Value::Null,
                other => other.clone(),
            }
        }
        if step.call == "keep" {
            ctx.keep(step.id.unwrap_or_default(), step.args.first().map_or(Value::Null, plain));
            return Ok(None);
        }
        if step.call == "manyRuns" {
            let runs = (0..step.args.first().and_then(Value::as_i64).unwrap_or(0))
                .map(|i| serde_json::json!({ "id": format!("r{i}"), "chatId": "c", "botId": "glory", "time": NOW - 1000 - i, "status": "Completed", "usage": { "input": 100 + i, "output": 10, "cacheRead": 0, "cacheWrite": 0, "model": "claude-opus-5-5", "apiCost": 0.01 + i as f64 / 1000.0, "priced": true } }))
                .collect();
            ctx.keep(step.id.unwrap_or_default(), Value::Array(runs));
            return Ok(None);
        }
        let arg = |at: usize| step.args.get(at).map_or(Value::Null, |value| ctx.value(&plain(value)));
        let id = |at: usize| step.args.get(at).and_then(|value| value.get("$obj")).and_then(Value::as_str).unwrap_or_default().to_owned();
        match step.call {
            "isModel" => some(list_of(&arg(0)).iter().map(|each| Value::Bool(is_decision_model(each))).collect::<Vec<_>>()),
            "modelField" => said(decision_model_field(&arg(0))),
            "routingField" => said(routing_field(&arg(0))),
            "routingOf" => some(routing_of(&arg(0), &arg(1)).map_or(Value::Null, |routing| routing.to_json())),
            "endpoint" => said(decision_endpoint(arg(0).as_str().unwrap_or_default(), &arg(1)).map(|found| found.map(|endpoint| endpoint.to_json()))),
            "decide" => some(decided(&arg(0))),
            "state" | "questions" => {
                let scene = arg(0);
                let bots = list_of(scene.at("bots"));
                let coordinator = scene.get("coordinator");
                if step.call == "questions" {
                    return some(brief(&routing_questions(bots, coordinator)));
                }
                some(brief(&routing_state(&RoutingScene {
                    project: scene.at("project"),
                    bots,
                    coordinator,
                    recent: list_of(scene.at("recent")),
                    message: scene.at("message"),
                })))
            }
            "verdict" => {
                let options = arg(1);
                let verdict =
                    routing_verdict(&answers_of(&arg(0)), options.text("coordinatorId").unwrap_or_default(), options.number("threshold").unwrap_or(0.0));
                some(verdict.to_json())
            }
            "wakeState" => some(brief(&wake_state(arg(0).at("project"), list_of(arg(0).at("cards"))))),
            "wakeQuestions" => some(wake_questions()),
            "gateField" => said(gate_field(&arg(0))),
            "gateState" => {
                let input = arg(0);
                some(brief(&gate_state(input.at("workflow"), input.at("step"), input.at("prompt"), input.at("inputs"))))
            }
            "gateQuestions" => some(brief(&gate_questions(&arg(0)))),
            "trace" => some(list_of(&arg(0)).iter().map(|each| routed_trace(each).unwrap_or(Value::Null)).collect::<Vec<_>>()),
            "percent" => some(list_of(&arg(0)).iter().map(|each| number(percent(each.as_f64().unwrap_or(f64::NAN)))).collect::<Vec<_>>()),
            "tokens" => some(list_of(&arg(0)).iter().map(|each| number(turn_tokens(&each.as_object().cloned().unwrap_or_default()))).collect::<Vec<_>>()),
            "surface" => some(list_of(&arg(0)).iter().map(|each| Value::from(surface_of(each.as_str().unwrap_or("")))).collect::<Vec<_>>()),
            "apiCost" => some(
                list_of(&arg(0))
                    .iter()
                    .map(|each| {
                        nullable(decision_api_cost(
                            each.text("model").unwrap_or_default(),
                            each.number("input").unwrap_or(0.0),
                            each.number("output").unwrap_or(0.0),
                            each.number("reported"),
                            &pricer(),
                        ))
                    })
                    .collect::<Vec<_>>(),
            ),
            "avoided" => {
                let ask = arg(0);
                let runs: Vec<Run> = list_of(ask.at("runs")).iter().filter_map(|each| each.as_object().cloned()).map(Run::from_map).collect();
                let wanted = ask.text("match").unwrap_or_default().to_owned();
                let matches = |run: &Run| run.bot_id.as_deref() == Some(wanted.as_str());
                let found = avoided_turn(
                    &runs,
                    &AvoidedAsk { matches: &matches, model: ask.text("model"), provider: ask.text("provider"), now: ask.number("now").unwrap_or(0.0) as i64 },
                    &pricer(),
                );
                some(avoided_json(&found))
            }
            "saving" => {
                let avoided = arg(1);
                let saving = saving_of(&arg(0).as_object().cloned().unwrap_or_default(), avoided.is_object().then(|| avoided_of(&avoided)).as_ref());
                let mut out = Map::new();
                out.insert("savedTokens".into(), number(saving.saved_tokens));
                out.insert("savedUsd".into(), nullable(saving.saved_usd));
                some(Value::Object(out))
            }
            "makeCall" => {
                let options = arg(1);
                let avoided = options.get("avoided").filter(|each| each.is_object()).map(avoided_of);
                let price = pricer();
                let mut made = decision_call(
                    &arg(0),
                    &CallOptions { avoided: avoided.as_ref(), saving: options.get("saving"), now: options.number("now").unwrap_or(0.0) as i64, price: &price },
                );
                let fresh = made.text("id").unwrap_or_default();
                assert!(
                    fresh.len() == 15
                        && fresh.starts_with("dc_")
                        && fresh[3..].bytes().enumerate().all(|(at, b)| if at == 8 { b == b'-' } else { b.is_ascii_hexdigit() }),
                    "the id of a call is dc_ and the first 12 characters of a uuid: {fresh}"
                );
                made.insert("id".into(), arg(2));
                some(Value::Object(made))
            }
            "ledger" | "none" | "bigLedger" => {
                let mut state = State::default();
                match step.call {
                    "ledger" => *state.key_mut("decisionCalls") = arg(0),
                    "bigLedger" => {
                        let count = arg(0).as_i64().unwrap_or(0);
                        *state.key_mut("decisionCalls") =
                            Value::Array((0..count).map(|i| serde_json::json!({ "id": format!("x{i}"), "at": NOW - 100 * DAY + i })).collect());
                    }
                    _ => {}
                }
                states.insert(step.id.unwrap_or_default().to_owned(), state);
                Ok(None)
            }
            other => {
                let name = id(0);
                let Some(state) = states.get_mut(&name) else { return Err(format!("no ledger {name} for {other}")) };
                match other {
                    "store" => some(store_decision_call(state, arg(1).as_object().cloned().unwrap_or_default(), arg(2).as_i64().unwrap_or(0))),
                    "mark" => some(mark_avoided(state, arg(1).as_str().unwrap_or_default(), &avoided_of(&arg(2))).unwrap_or(Value::Null)),
                    "kept" => some(state.key("decisionCalls").clone()),
                    "edges" => {
                        let kept = list_of(state.key("decisionCalls"));
                        let mut out = Map::new();
                        out.insert("length".into(), kept.len().into());
                        out.insert("first".into(), kept.first().map_or(Value::Null, |each| each.at("id").clone()));
                        out.insert("last".into(), kept.last().map_or(Value::Null, |each| each.at("id").clone()));
                        some(Value::Object(out))
                    }
                    "between" | "summary" => {
                        let options = arg(3);
                        let found = decision_calls_between(
                            state,
                            arg(1).as_i64().unwrap_or(0),
                            arg(2).as_i64().unwrap_or(0),
                            options.text("billing"),
                            options.text("botId"),
                        );
                        if other == "between" {
                            some(found.into_iter().cloned().collect::<Vec<_>>())
                        } else {
                            some(decision_summary(&found).unwrap_or(Value::Null))
                        }
                    }
                    other => Err(format!("no function {other}")),
                }
            }
        }
    });
    assert!(steps > 200, "{steps} steps");
}
