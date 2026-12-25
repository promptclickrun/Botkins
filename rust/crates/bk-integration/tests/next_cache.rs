//! The real Next host and gateway, with a scripted engine API and Responses upstream on loopback.
//! This checks the requests sent to the model, not cache hits at a paid provider or the pinned binary.

use std::{
    collections::{BTreeMap, HashMap},
    convert::Infallible,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{Path as RoutePath, State},
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Sse, sse::Event},
    routing::{get, post},
};
use bk_gateway::{CodexCli, CodexFuture, GatewayError, GatewayOptions, HttpClient, HttpFuture, HttpRequest, HttpResponse, KeyedConfig, ModelEntry};
use bk_integration::harness;
use bk_next::{
    Host, Options,
    api::EngineApi,
    config::EngineDirs,
    failure::{Failure, Outcome},
    gateway::GatewayPort,
    host::Launcher,
    install::EngineInstall,
    plans::Plans,
    process::EngineProcess,
    workspace::{Billing, testing::Scripted},
};
use bk_proto::session::call;
use futures_util::{StreamExt, stream};
use serde_json::{Value, json, value::RawValue};
use tokio::{
    net::TcpListener,
    sync::{broadcast, watch},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

const MODEL: &str = "gpt-cache-fixture";
const A_RULE: &str = "Use the orchard persona.";
const B_RULE: &str = "Use the lighthouse persona.";
const A_FIRST: &str = "Orchard first question";
const A_NEXT: &str = "Orchard follow-up question";
const B_FIRST: &str = "Lighthouse first question";
const READ_RESULT: &str = "Orchard tool output";
const A_REPLY: &str = "Orchard first answer.";
const A_NEXT_REPLY: &str = "Orchard follow-up answer.";
const B_REPLY: &str = "Lighthouse answer.";

struct Loopback {
    url: String,
    task: JoinHandle<std::io::Result<()>>,
}

impl Loopback {
    async fn serve(app: Router) -> Result<Self> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let task = tokio::spawn(async move { axum::serve(listener, app).await });
        Ok(Self { url, task })
    }
}

impl Drop for Loopback {
    fn drop(&mut self) {
        self.task.abort();
    }
}

struct Received {
    headers: HeaderMap,
    body: BTreeMap<String, Box<RawValue>>,
}

impl Received {
    fn input(&self) -> Vec<&str> {
        serde_json::from_str::<Vec<&RawValue>>(self.body["input"].get()).unwrap().into_iter().map(RawValue::get).collect()
    }

    fn assert_session(&self, engine_id: &str, instructions: &str, absent: &[&str]) {
        let key = self.body.get("prompt_cache_key").expect("the upstream request must carry a cache key");
        let key: &str = serde_json::from_str(key.get()).expect("the cache key must be text");
        assert!(!key.trim().is_empty(), "the upstream cache key must not be blank");
        assert_eq!(key, engine_id, "the cache key must be the engine session id");
        for header in ["session-id", "x-client-request-id"] {
            assert_eq!(self.headers.get(header).and_then(|value| value.to_str().ok()), Some(key), "upstream {header}");
        }

        let developer: Value = serde_json::from_str(self.input()[0]).unwrap();
        assert_eq!(developer["role"], "developer");
        let prompt = developer.pointer("/content/0/text").and_then(Value::as_str).expect("the upstream developer prompt must have text");
        assert!(prompt.contains(instructions), "the registered session prompt was not sent: {prompt}");
        for marker in absent {
            assert!(!self.body["input"].get().contains(marker), "{engine_id} received unrelated content: {marker}");
        }
    }
}

type UpstreamLog = Arc<Mutex<Vec<Received>>>;

async fn upstream(State(seen): State<UpstreamLog>, headers: HeaderMap, body: Bytes) -> impl IntoResponse {
    let number = {
        let mut seen = seen.lock().unwrap();
        seen.push(Received { headers, body: serde_json::from_slice(&body).expect("valid upstream JSON") });
        seen.len()
    };
    let item = match number {
        1 => json!({
            "type": "function_call", "id": "fc_cache", "call_id": "call_cache",
            "name": "read", "arguments": "{\"filePath\":\"cache-fixture.txt\"}", "status": "completed"
        }),
        2..=4 => {
            let text = [A_REPLY, B_REPLY, A_NEXT_REPLY][number - 2];
            json!({
                "type": "message", "id": format!("msg_{number}"), "role": "assistant", "status": "completed",
                "content": [{"type": "output_text", "text": text, "annotations": []}]
            })
        }
        _ => return (StatusCode::INTERNAL_SERVER_ERROR, "unexpected extra model request").into_response(),
    };
    let done = json!({"type": "response.output_item.done", "output_index": 0, "item": item});
    let complete = json!({
        "type": "response.completed",
        "response": {"id": format!("resp_{number}"), "object": "response", "status": "completed", "output": []}
    });
    ([("content-type", "text/event-stream")], format!("event: response.output_item.done\ndata: {done}\n\nevent: response.completed\ndata: {complete}\n\n"))
        .into_response()
}

struct UpstreamHttp {
    client: reqwest::Client,
    url: String,
}

impl HttpClient for UpstreamHttp {
    fn send(&self, request: HttpRequest, cancel: CancellationToken) -> HttpFuture {
        let client = self.client.clone();
        let url = self.url.clone();
        Box::pin(async move {
            assert!(request.method == "POST" && request.url == bk_gateway::chatgpt::CHATGPT_URL, "unexpected model-service route");
            assert!(request.headers.get("authorization").is_some_and(|value| value == "Bearer fixture-token"), "only the fixture sign-in may go upstream");
            let mut post = client.post(url).body(request.body);
            for (name, value) in request.headers {
                post = post.header(name, value);
            }
            let reply = tokio::select! {
                () = cancel.cancelled() => return Err(GatewayError::Cancelled),
                reply = post.send() => reply.map_err(|error| GatewayError::Message(error.to_string()))?,
            };
            let status = reply.status().as_u16();
            let headers = reply.headers().iter().map(|(name, value)| (name.to_string(), value.to_str().unwrap().to_owned())).collect();
            let body = reply.bytes_stream().map(|part| part.map_err(|error| GatewayError::Message(error.to_string())));
            Ok(HttpResponse { status, headers, body: Box::pin(body) })
        })
    }
}

struct FixtureCodex;

impl CodexCli for FixtureCodex {
    fn renew(&self) -> CodexFuture<()> {
        panic!("this loopback test must not renew a Codex sign-in")
    }

    fn models(&self) -> CodexFuture<Vec<ModelEntry>> {
        Box::pin(async {
            Ok(vec![ModelEntry {
                id: MODEL.into(),
                name: "Cache Fixture".into(),
                context_window: Some(128_000),
                max_prompt: None,
                max_output: None,
                efforts: Vec::new(),
                default_effort: None,
                vision: false,
                tools: true,
                recommended: true,
            }])
        })
    }
}

struct Conversation {
    model: Value,
    agent: Value,
    input: Vec<Value>,
}

struct Engine {
    client: reqwest::Client,
    gateway_url: String,
    config: PathBuf,
    chats: Mutex<HashMap<String, Conversation>>,
    events: broadcast::Sender<Value>,
}

async fn create_session(State(engine): State<Arc<Engine>>, Json(body): Json<Value>) -> Json<Value> {
    let mut chats = engine.chats.lock().unwrap();
    let id = format!("ses_cache_{}", chats.len() + 1);
    let model = body["model"].clone();
    let agent = body["agent"].clone();
    chats.insert(id.clone(), Conversation { model: model.clone(), agent: agent.clone(), input: Vec::new() });
    Json(json!({"data": {"id": id, "model": model, "agent": agent}}))
}

async fn engine_events(State(engine): State<Arc<Engine>>) -> impl IntoResponse {
    let hello = stream::iter([Ok::<_, Infallible>(Event::default().data(r#"{"type":"server.connected","data":{}}"#))]);
    let events = stream::unfold(engine.events.subscribe(), |mut events| async move {
        match events.recv().await {
            Ok(data) => Some((Ok(Event::default().data(data.to_string())), events)),
            Err(broadcast::error::RecvError::Lagged(count)) => panic!("engine event stream lost {count} events"),
            Err(broadcast::error::RecvError::Closed) => None,
        }
    });
    Sse::new(hello.chain(events))
}

async fn engine_prompt(State(engine): State<Arc<Engine>>, RoutePath(id): RoutePath<String>, Json(body): Json<Value>) -> impl IntoResponse {
    let answer = engine.turn(&id, &body).await;
    match answer {
        Ok(()) => Json(json!({"data": {"id": "ibx_fixture"}})).into_response(),
        Err(error) => (StatusCode::BAD_GATEWAY, Json(json!({"message": format!("{error:#}")}))).into_response(),
    }
}

fn text_at<'a>(value: &'a Value, pointer: &str) -> Result<&'a str> {
    value.pointer(pointer).and_then(Value::as_str).filter(|text| !text.is_empty()).with_context(|| format!("missing text at {pointer}"))
}

impl Engine {
    fn event(&self, session: &str, kind: &str, mut data: Value) -> Result<()> {
        data["sessionID"] = json!(session);
        self.events.send(json!({"type": kind, "data": data})).context("Next is listening to engine events")?;
        Ok(())
    }

    async fn turn(&self, id: &str, body: &Value) -> Result<()> {
        let (model, agent, mut input) = {
            let chats = self.chats.lock().unwrap();
            let chat = chats.get(id).context("Next sent to an open engine session")?;
            (chat.model.clone(), chat.agent.clone(), chat.input.clone())
        };
        let config: Value = serde_json::from_slice(&tokio::fs::read(&self.config).await.context("read Next's generated engine config")?)?;
        let connection = text_at(&model, "/providerID")?;
        let model = text_at(&model, "/id")?;
        let agent = agent.as_str().context("the session named a configured agent")?;
        let provider = &config["providers"][connection];
        let base = text_at(provider, "/settings/baseURL")?;
        ensure!(base.starts_with(&format!("{}/", self.gateway_url)), "Next's engine configuration must point at this test's gateway");
        let system = text_at(&config["agents"][agent], "/system")?;
        let secret = text_at(provider, "/settings/apiKey")?;

        input.push(json!({"role": "user", "content": text_at(body, "/text")?}));
        self.event(id, "session.execution.started", json!({}))?;
        let tools = json!([{
            "type": "function", "name": "read", "description": "Read the test fixture.",
            "parameters": {"type": "object", "properties": {"filePath": {"type": "string"}}, "required": ["filePath"]}
        }]);
        for step in 0..2 {
            let mut request = json!({"model": model, "instructions": system, "input": input, "tools": tools, "stream": true});
            if step == 1 {
                request["prompt_cache_key"] = json!("sdk-generated-key");
            }
            let response = self.client.post(format!("{base}/responses")).bearer_auth(secret).header("x-opencode-session-id", id).json(&request).send().await?;
            let status = response.status();
            let response = response.text().await?;
            ensure!(status.is_success(), "gateway returned {status}: {response}");
            let completed: Value = serde_json::from_str(
                response
                    .lines()
                    .skip_while(|line| *line != "event: response.completed")
                    .nth(1)
                    .and_then(|line| line.strip_prefix("data: "))
                    .context("gateway sent a completed Responses event")?,
            )?;
            let item = completed.pointer("/response/output/0").context("gateway completed the streamed output item")?;
            if item["type"] == "function_call" {
                ensure!(step == 0 && item["name"] == "read", "unexpected scripted tool call: {item}");
                let call = text_at(item, "/call_id")?;
                let args: Value = serde_json::from_str(text_at(item, "/arguments")?)?;
                self.event(id, "session.tool.called", json!({"id": call, "name": "read", "input": args}))?;
                self.event(id, "session.tool.success", json!({"id": call, "content": [{"type": "text", "text": READ_RESULT}]}))?;
                input.push(item.clone());
                input.push(json!({"type": "function_call_output", "call_id": call, "output": READ_RESULT}));
            } else {
                let answer = text_at(item, "/content/0/text")?;
                self.event(id, "session.text.delta", json!({"delta": answer}))?;
                self.event(id, "session.text.ended", json!({"text": answer}))?;
                input.push(item.clone());
                self.chats.lock().unwrap().get_mut(id).unwrap().input = input;
                return self.event(id, "session.execution.succeeded", json!({}));
            }
        }
        anyhow::bail!("the scripted tool did not lead to an answer")
    }
}

struct Attach {
    client: reqwest::Client,
    plans: Arc<Plans>,
    running: Mutex<Option<(Loopback, watch::Sender<bool>)>>,
}

#[async_trait::async_trait]
impl Launcher for Attach {
    async fn launch(&self, dirs: &EngineDirs) -> Outcome<EngineProcess> {
        let address = self.plans.address().ok_or_else(|| Failure::new("Next must start the gateway before the engine."))?;
        let engine = Arc::new(Engine {
            client: self.client.clone(),
            gateway_url: address.base_url,
            config: dirs.file.clone(),
            chats: Mutex::default(),
            events: broadcast::channel(32).0,
        });
        let app = Router::new()
            .route("/api/event", get(engine_events))
            .route("/api/model", get(|| async { Json(json!({"data": [{"providerID": "botkins-chatgpt", "modelID": MODEL}]})) }))
            .route("/api/agent", get(|| async { Json(json!({"data": []})) }))
            .route("/api/session", post(create_session))
            .route("/api/session/{id}/prompt", post(engine_prompt))
            .with_state(engine);
        let server = Loopback::serve(app).await.map_err(|error| Failure::new(error.to_string()))?;
        let api = Arc::new(EngineApi::new(server.url.clone(), "fixture-engine-password".into())?);
        let (process, exit) = EngineProcess::attached(api);
        *self.running.lock().unwrap() = Some((server, exit));
        Ok(process)
    }
}

async fn dispatch(host: &Arc<Host>, method: &str, data: Value) -> Result<Value> {
    tokio::time::timeout(Duration::from_secs(10), bk_next::dispatch(host, method, data, CancellationToken::new()))
        .await
        .with_context(|| format!("{method} did not finish"))?
        .with_context(|| format!("{method} failed"))
}

async fn open(host: &Arc<Host>, folder: &Path, id: &str, instructions: &str) -> Result<()> {
    // The native read-only plan offers `read` without starting the user's login shell for tool variables.
    dispatch(
        host,
        call::OPEN,
        json!({"spec": {
            "sessionId": id, "folder": folder, "instructions": instructions, "nativePlan": true,
            "model": {"model": MODEL, "provider": "codex", "source": "chatgpt"},
        }}),
    )
    .await?;
    Ok(())
}

async fn send(host: &Arc<Host>, id: &str, turn: &str, prompt: &str) -> Result<Value> {
    dispatch(host, call::SEND, json!({"sessionId": id, "turn": turn, "message": {"prompt": prompt}})).await
}

#[tokio::test]
async fn next_keeps_the_upstream_cache_prefix_and_key_scoped_to_the_engine_session() -> Result<()> {
    assert_cache_contract(false).await
}

#[tokio::test]
async fn next_keeps_the_same_cache_contract_when_models_were_listed_first() -> Result<()> {
    assert_cache_contract(true).await
}

async fn assert_cache_contract(list_models_first: bool) -> Result<()> {
    let root = tempfile::tempdir()?;
    let codex = root.path().join("codex-fixture");
    let folder = root.path().join("work");
    std::fs::create_dir(&codex)?;
    std::fs::create_dir(&folder)?;
    std::fs::write(codex.join("auth.json"), br#"{"tokens":{"access_token":"fixture-token","account_id":"fixture-account"}}"#)?;
    let seen = UpstreamLog::default();
    let model = Loopback::serve(Router::new().route("/responses", post(upstream)).with_state(seen.clone())).await?;
    let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
    let http = Arc::new(UpstreamHttp { client: client.clone(), url: format!("{}/responses", model.url) });
    // Supply dummy settings so the gateway does not look up provider keys or a base URL in the environment.
    let keys = ["openai-api", "openrouter"]
        .into_iter()
        .map(|id| (id.into(), KeyedConfig { api_key: "unused-fixture-key".into(), base_url: Some("https://unused-fixture.invalid/v1".into()) }))
        .collect();
    let billing = Billing::default();
    let plans = Arc::new(
        Plans::with_setup(
            GatewayOptions { codex_home: Some(codex), keys, ..Default::default() },
            Default::default(),
            billing.clone(),
            harness::setup(None, None, None),
        )
        .with_http(http)
        .with_codex(Arc::new(FixtureCodex)),
    );
    let engine = Arc::new(Attach { client, plans: plans.clone(), running: Mutex::default() });
    let data = root.path().join("data");
    let mut opts = Options::new(data.clone(), Scripted::new(), plans, EngineInstall::new(data.join("bin"))?.downloading(false));
    opts.billing = billing;
    opts.launcher = Some(engine.clone());
    let host = Host::new(opts).await?;

    if list_models_first {
        let models = dispatch(&host, call::MODELS, json!({})).await?;
        assert!(models.as_array().unwrap().iter().any(|entry| entry["id"] == MODEL && entry["available"] == true));
    }

    open(&host, &folder, "a", A_RULE).await?;
    open(&host, &folder, "b", B_RULE).await?;
    assert_eq!(send(&host, "a", "turn1", A_FIRST).await?["text"], A_REPLY);
    assert_eq!(send(&host, "b", "turn1", B_FIRST).await?["text"], B_REPLY);
    assert_eq!(send(&host, "a", "turn2", A_NEXT).await?["text"], A_NEXT_REPLY);
    let reference = |id| host.session(id).and_then(|session| session.reference()).expect("Next kept this session's engine reference");
    let (a, b) = (reference("a"), reference("b"));
    assert_ne!(a, b, "the two chats must have different engine sessions");
    if let Some((_, exit)) = engine.running.lock().unwrap().as_ref() {
        exit.send_replace(true);
    }
    host.shutdown().await;

    let seen = seen.lock().unwrap();
    let [first, continued, other, next] = seen.as_slice() else {
        panic!("expected exactly four upstream requests (including one tool continuation), got {}", seen.len());
    };
    for request in [first, continued, next] {
        request.assert_session(&a, A_RULE, &[B_RULE, B_FIRST, B_REPLY, "<<botkins-session-prompt>>"]);
    }
    other.assert_session(&b, B_RULE, &[A_RULE, A_FIRST, A_REPLY, A_NEXT, READ_RESULT, "<<botkins-session-prompt>>"]);
    let (first_input, continued_input, other_input, next_input) = (first.input(), continued.input(), other.input(), next.input());
    assert!(continued_input.starts_with(&first_input), "tool continuation changed the serialized prompt prefix");
    assert!(next_input.starts_with(&continued_input), "the second turn changed the serialized prompt prefix");
    let user = |raw: &str, expected: &str| {
        let item: Value = serde_json::from_str(raw).unwrap();
        assert_eq!(item["role"], "user");
        assert!(item["content"].as_str().unwrap().ends_with(expected), "wrong user prompt: {item}");
    };
    assert_eq!(first_input.len(), 2);
    user(first_input[1], A_FIRST);
    assert_eq!(other_input.len(), 2);
    user(other_input[1], B_FIRST);
    assert_eq!(continued_input.len(), 4);
    let call: Value = serde_json::from_str(continued_input[2])?;
    let tool: Value = serde_json::from_str(continued_input[3])?;
    assert_eq!(call["type"], "function_call");
    assert_eq!(call["name"], "read");
    assert_eq!(call["call_id"], "call_cache");
    assert_eq!(tool, json!({"type": "function_call_output", "call_id": call["call_id"], "output": READ_RESULT}));
    assert_eq!(next_input.len(), 6);
    let reply: Value = serde_json::from_str(next_input[4])?;
    assert_eq!(reply["role"], "assistant");
    assert_eq!(reply.pointer("/content/0/text"), Some(&json!(A_REPLY)));
    user(next_input[5], A_NEXT);
    let tools: Value = serde_json::from_str(first.body["tools"].get())?;
    assert_eq!(tools.pointer("/0/name"), Some(&json!("read")));
    for request in [continued, next] {
        assert_eq!(request.body["tools"].get(), first.body["tools"].get(), "tool schemas are part of the stable prefix");
    }
    Ok(())
}
