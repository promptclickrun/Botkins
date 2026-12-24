//! Replays the golden scenarios of the whole gateway (`harness/gateway.mjs`): each is a request to the server over a
//! loopback socket with a made-up network behind it, and what the JavaScript server sent upstream and answered.
mod common;

use std::{
    collections::{BTreeMap, HashMap},
    future::Future,
    path::Path,
    pin::Pin,
    sync::{Arc, Mutex},
};

use bk_gateway::{
    CodexCli, CodexFuture, Gateway, GatewayOptions, PlanError, Pricing, Redirects, SessionRoute,
    copilot::{CopilotApi, CopilotLending, LendFuture, Lent},
    opencode::OpenCodeRelay,
    seams::{BoxFuture, Credentials, SpeedRecord},
    sessions::{Callback, WarmReport},
    timing::Timing,
};
use common::{Answer, FakeHttp, golden, js_json};
use serde_json::{Value, json};
use tokio_util::sync::CancellationToken;

type Events = Arc<Mutex<Vec<Value>>>;

fn note(events: &Events, event: Value) {
    events.lock().expect("events").push(event);
}

struct Codex {
    home: std::path::PathBuf,
    tokens: Vec<String>,
    renew_to: bool,
    at: Mutex<usize>,
    events: Events,
}

fn write_sign_in(home: &Path, token: &str, account: &str) {
    std::fs::write(home.join("auth.json"), json!({"tokens": {"access_token": token, "account_id": account}}).to_string()).expect("auth.json");
}

impl CodexCli for Codex {
    fn renew(&self) -> CodexFuture<()> {
        note(&self.events, json!({"renew": true}));
        if self.renew_to {
            let mut at = self.at.lock().expect("position");
            *at = (*at + 1).min(self.tokens.len() - 1);
            write_sign_in(&self.home, &self.tokens[*at], "acct-1");
        }
        Box::pin(async { Ok(()) })
    }

    fn models(&self) -> CodexFuture<Vec<bk_gateway::ModelEntry>> {
        Box::pin(async { Ok(Vec::new()) })
    }
}

struct Lender {
    lends: Vec<Value>,
    taken: Mutex<usize>,
    events: Events,
}

impl CopilotLending for Lender {
    fn credentials(&self, model: Option<String>, fresh: bool) -> LendFuture<Lent> {
        note(&self.events, json!({"borrow": {"model": model, "fresh": fresh}}));
        let spec = {
            let mut taken = self.taken.lock().expect("position");
            let spec = self.lends[(*taken).min(self.lends.len() - 1)].clone();
            *taken += 1;
            spec
        };
        Box::pin(async move {
            if let Some(failure) = spec.get("fail") {
                return Err(bk_gateway::copilot::LendError {
                    status: failure["status"].as_u64().map(|status| status as u16),
                    message: failure["message"].as_str().unwrap_or("").to_owned(),
                });
            }
            let at = spec["at"].as_i64().unwrap_or(if fresh { bk_base::now_ms() } else { 0 });
            let headers = spec["headers"]
                .as_object()
                .map(|each| each.iter().map(|(name, value)| (name.clone(), value.as_str().unwrap_or("").to_owned())).collect())
                .unwrap_or_default();
            Ok(Lent { url: spec["url"].as_str().unwrap_or("").to_owned(), headers, at })
        })
    }

    fn forget(&self) {
        note(&self.events, json!({"forget": true}));
    }

    fn endpoints(&self, _model: Option<String>) -> Pin<Box<dyn Future<Output = HashMap<String, CopilotApi>> + Send>> {
        Box::pin(async { HashMap::new() })
    }
}

struct Keys {
    key: Option<(String, String)>,
    lender: Option<Arc<Lender>>,
}

impl Credentials for Keys {
    fn key(&self, provider: &str) -> BoxFuture<Option<String>> {
        let key = self.key.as_ref().filter(|(id, _)| id == provider).map(|(_, key)| key.clone());
        Box::pin(async move { key })
    }

    fn copilot(&self) -> Option<Arc<dyn CopilotLending>> {
        self.lender.clone().map(|lender| lender as Arc<dyn CopilotLending>)
    }
}

struct Prices {
    tier: Option<String>,
    events: Events,
}

impl Pricing for Prices {
    fn speed_tier(&self, provider: &str, model: &Value, speed: &str) -> BoxFuture<Option<String>> {
        note(&self.events, json!({"speedTier": [provider, model, speed]}));
        let tier = self.tier.clone();
        Box::pin(async move { tier })
    }

    fn record(&self, record: SpeedRecord) {
        let mut entry = json!({"provider": record.provider, "model": record.model});
        if let Some(session) = record.session {
            entry["session"] = session.into();
        }
        if let Some(speed) = record.speed {
            entry["speed"] = speed.into();
        }
        if let Some(resolved) = record.resolved {
            entry["resolved"] = resolved.into();
        }
        note(&self.events, json!({"ledger": entry}));
    }
}

struct OpenCode {
    steps: Vec<Value>,
    events: Events,
}

impl OpenCodeRelay for OpenCode {
    fn turn(&self, body: Value, emit: bk_gateway::opencode::Emit, _cancel: CancellationToken) -> Pin<Box<dyn Future<Output = Result<(), PlanError>> + Send>> {
        note(&self.events, json!({"opencodeTurn": {"stream": body.get("stream").cloned().unwrap_or(Value::Null)}}));
        let steps = self.steps.clone();
        Box::pin(async move {
            for step in steps {
                if let Some(chunk) = step.get("chunk") {
                    emit(chunk.clone()).await?;
                }
                if let Some(failure) = step.get("throw") {
                    return Err(PlanError::new(
                        failure["status"].as_u64().unwrap_or(500) as u16,
                        failure["type"].as_str().unwrap_or("api_error"),
                        failure["message"].as_str().unwrap_or(""),
                    ));
                }
            }
            Ok(())
        })
    }
}

fn upstream_answer(list: &[Value], at: usize) -> Answer {
    let each =
        list.get(at - 1).or(list.last()).cloned().unwrap_or_else(|| json!({"status": 200, "headers": {"content-type": "application/json"}, "chunks": ["{}"]}));
    if let Some(words) = each["reject"].as_str() {
        return Answer { reject: Some(words.to_owned()), ..Answer::default() };
    }
    Answer {
        status: each["status"].as_u64().unwrap_or(200) as u16,
        headers: each["headers"]
            .as_object()
            .into_iter()
            .flatten()
            .map(|(name, value)| (name.to_lowercase(), value.as_str().unwrap_or("").to_owned()))
            .collect(),
        chunks: each["chunks"].as_array().into_iter().flatten().map(|chunk| chunk.as_str().unwrap_or("").as_bytes().to_vec()).collect(),
        reject: None,
    }
}

async fn replay(scenario: &Value) -> Value {
    let setup = &scenario["setup"];
    let events: Events = Events::default();
    let home = tempfile::tempdir().expect("a codex folder");
    let keyed_dir = tempfile::tempdir().expect("a keyed folder");
    let upstream: Vec<Value> = scenario["upstream"].as_array().cloned().unwrap_or_default();
    let http = FakeHttp::new(move |at, _| upstream_answer(&upstream, at));

    let codex: Option<Arc<dyn CodexCli>> = setup.get("chatgpt").map(|spec| {
        let tokens: Vec<String> = spec["tokens"].as_array().into_iter().flatten().filter_map(|token| token.as_str().map(str::to_owned)).collect();
        write_sign_in(home.path(), &tokens[0], spec["account"].as_str().unwrap_or("acct-1"));
        Arc::new(Codex { home: home.path().to_owned(), tokens, renew_to: spec["renewTo"] == true, at: Mutex::new(0), events: events.clone() })
            as Arc<dyn CodexCli>
    });
    let options = GatewayOptions {
        codex_home: Some(home.path().to_owned()),
        version: "9.9.9".to_owned(),
        keyed_dir: Some(keyed_dir.path().to_owned()),
        ..GatewayOptions::default()
    };
    let gateway = Gateway::start_with(options, Arc::new(http.clone()), codex).await.expect("the gateway starts");

    let lender = setup
        .get("copilot")
        .map(|spec| Arc::new(Lender { lends: spec["lends"].as_array().cloned().unwrap_or_default(), taken: Mutex::new(0), events: events.clone() }));
    let keyed = setup.get("keyed").map(|spec| {
        let id = spec["id"].as_str().unwrap_or("").to_owned();
        gateway.keyed().settings.configure(&id, &spec.get("config").cloned().unwrap_or_else(|| json!({}))).expect("configured");
        (id, spec["key"].as_str().unwrap_or("sk-live-123456").to_owned())
    });
    gateway.set_credentials(Arc::new(Keys { key: keyed, lender }));
    gateway.set_pricing(Arc::new(Prices { tier: setup["tier"].as_str().map(str::to_owned), events: events.clone() }));
    if let Some(spec) = setup.get("opencode") {
        gateway.set_opencode(Some(Arc::new(OpenCode { steps: spec["steps"].as_array().cloned().unwrap_or_default(), events: events.clone() })));
    }
    for text in setup["trusted"].as_array().into_iter().flatten().filter_map(Value::as_str) {
        gateway.trusted_prompts().set(&text[..8], text);
    }
    if let Some(spec) = setup.get("session") {
        let bridge = spec["bridge"].as_str().map(str::to_owned);
        let route = SessionRoute {
            bridge: bridge.clone(),
            prompt: spec["prompt"].as_str().unwrap_or("You are Botkins, the session prompt.").to_owned(),
            routes: spec["routes"].as_object().into_iter().flatten().map(|(name, path)| (name.clone(), path.as_str().unwrap_or("").to_owned())).collect::<BTreeMap<_, _>>(),
            max_output_tokens: spec["maxOutputTokens"].as_u64(),
            code_mode: spec["codeMode"] == true,
            compaction_prompt: spec["compactionPrompt"].as_str().map(str::to_owned),
            can_warm: spec["canWarm"].as_bool().map(|allowed| Callback(Arc::new(move || allowed) as Arc<dyn Fn() -> bool + Send + Sync>)),
            on_warm: (spec["onWarm"] == true).then(|| {
                let events = events.clone();
                Callback(Arc::new(move |report: WarmReport| {
                    let mut entry = json!({"readTokens": report.usage.read_tokens, "writeTokens": report.usage.write_tokens, "write1hTokens": report.usage.write_1h_tokens, "inputTokens": report.usage.input_tokens, "at": "<ms>"});
                    entry["model"] = report.model.into();
                    note(&events, json!({"warm": entry}));
                }) as Arc<dyn Fn(WarmReport) + Send + Sync>)
            }),
            ..SessionRoute::default()
        };
        gateway.register_session(spec["id"].as_str().unwrap_or("ses_1"), route);
        if let Some(bridge) = &bridge {
            if let Some(filter) = spec["filter"].as_str().map(str::to_owned) {
                gateway.result_filters().set(
                    bridge,
                    Arc::new(move |result| {
                        let upper = filter == "upper";
                        Box::pin(async move { Some(if upper { result.text.to_uppercase() } else { result.text }) })
                    }),
                );
            }
            if let Some(retention) = spec["retention"].as_str() {
                gateway.timings().set_retention(bridge, retention);
            }
            if spec["timing"] == true {
                let events = events.clone();
                gateway.timings().set(
                    bridge,
                    Arc::new(move |timing| {
                        let entry = match timing {
                            Timing::Request(_) => json!(["request", "<ms>"]),
                            Timing::Response(_) => json!(["response", "<ms>"]),
                            Timing::ToolSchema(value) => json!(["toolSchema", value]),
                            Timing::ContextBreakdown(value) => json!(["contextBreakdown", value]),
                            Timing::Answers(model) => json!(["answers", model]),
                            Timing::CacheWrites(split) => json!(["cacheWrites", {"cacheWrite1h": split.cache_write_1h, "cacheWrite5m": split.cache_write_5m}]),
                        };
                        note(&events, json!({"timing": entry}));
                    }),
                );
            }
        }
    }

    let request = &scenario["request"];
    let client = reqwest::Client::new();
    let method = request["method"].as_str().unwrap_or("POST");
    let mut builder = client.request(method.parse().expect("a method"), format!("{}{}", gateway.base_url(), request["path"].as_str().unwrap_or("")));
    for (name, value) in request["headers"].as_object().into_iter().flatten() {
        builder = builder.header(name, value.as_str().unwrap_or(""));
    }
    match request["auth"].as_str().unwrap_or("bearer") {
        "bearer" => builder = builder.header("authorization", format!("Bearer {}", gateway.secret())),
        "x-api-key" => builder = builder.header("x-api-key", gateway.secret()),
        "wrong" => builder = builder.header("authorization", "Bearer nope"),
        _ => {}
    }
    let body = match (request.get("body"), request["bigBytes"].as_u64()) {
        (_, Some(size)) => Some("x".repeat(size as usize)),
        (Some(Value::String(text)), _) => Some(text.clone()),
        (Some(other), _) => Some(js_json(other)),
        _ => None,
    };
    if let Some(text) = body.filter(|_| method != "GET") {
        if request["headers"]["content-type"].is_null() {
            builder = builder.header("content-type", "application/json");
        }
        builder = builder.body(text);
    }
    let response = builder.send().await.expect("the gateway answers");
    let status = response.status().as_u16();
    let kept: Vec<(String, String)> = ["content-type", "retry-after", "cache-control"]
        .iter()
        .filter_map(|name| response.headers().get(*name).map(|value| (name.to_string(), value.to_str().unwrap_or("").to_owned())))
        .collect();
    let text = response.text().await.unwrap_or_default();
    // What the gateway does after the answer has been sent (reports to the harness) is given a moment.
    tokio::time::sleep(std::time::Duration::from_millis(30)).await;
    gateway.shutdown().await;

    let calls: Vec<Value> = http
        .requests()
        .iter()
        .map(|call| {
            let headers: serde_json::Map<String, Value> = call.headers.iter().map(|(name, value)| (name.to_lowercase(), if name.eq_ignore_ascii_case("x-request-id") { json!("<uuid>") } else { json!(value) })).collect();
            json!({"url": call.url, "method": call.method, "headers": headers, "body": if call.body.is_empty() { Value::Null } else { json!(String::from_utf8_lossy(&call.body)) }, "redirect": if call.redirects == Redirects::Refuse { json!("error") } else { Value::Null }})
        })
        .collect();
    let events = events.lock().expect("events").clone();
    json!({"calls": calls, "answer": {"status": status, "headers": kept.into_iter().map(|(name, value)| (name, json!(value))).collect::<serde_json::Map<_, _>>(), "body": text}, "events": events})
}

/// Keys sorted, so two objects with the same fields compare equal.
fn sorted(value: &Value) -> Value {
    match value {
        Value::Object(fields) => {
            Value::Object(fields.iter().map(|(name, each)| (name.clone(), sorted(each))).collect::<BTreeMap<_, _>>().into_iter().collect())
        }
        Value::Array(items) => Value::Array(items.iter().map(sorted).collect()),
        other => other.clone(),
    }
}

async fn check(part: &str) {
    let mut failures = Vec::new();
    for scenario in golden(part) {
        let got = replay(&scenario).await;
        let want = &scenario["out"];
        for (label, got, want) in
            [("upstream", &got["calls"], &want["calls"]), ("answer", &got["answer"], &want["answer"]), ("events", &got["events"], &want["events"])]
        {
            if js_json(&sorted(got)) != js_json(&sorted(want)) {
                failures.push(format!("{} / {label}\n   got:  {}\n   want: {}", scenario["name"], js_json(got), js_json(want)));
            }
        }
    }
    assert!(failures.is_empty(), "{} scenario parts differ:\n{}", failures.len(), failures.join("\n"));
}

#[tokio::test(flavor = "multi_thread")]
async fn plans_keys_and_refusals() {
    check("gateway-scenarios-1").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn the_botkins_harness() {
    check("gateway-scenarios-2").await;
}
