//! The plans: the gateway of `bk_gateway` set up by the host, with the keys the workspace tells and
//! the billing it must hear before the usage of a request.
#![cfg(feature = "gateway")]

mod support;

use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use bk_gateway::{
    ClaudeAnswer, ClaudePlan, ClaudeRequest, Credentials, GatewayOptions, HttpBody, HttpClient, HttpFuture, HttpRequest, HttpResponse, PlanError, Pricing,
    seams::{BoxFuture, Off, RequestListener, UsageListener},
};
use bk_ipc::{Handler, Incoming, Options, Peer, RpcError};
use bk_next::{
    gateway::GatewayPort,
    keys::Keys,
    plans::{Plans, Setup},
    workspace::{Billing, PeerWorkspace, Workspace},
};
use bk_proto::session::{Told, call};
use bytes::Bytes;
use serde_json::{Value, json, value::RawValue};
use support::*;
use tokio_util::sync::CancellationToken;

/// The network of the gateway: every request is kept, and each is answered with an empty reply.
#[derive(Clone, Default)]
struct Pipe {
    seen: Arc<Mutex<Vec<HttpRequest>>>,
}

impl HttpClient for Pipe {
    fn send(&self, request: HttpRequest, _cancel: CancellationToken) -> HttpFuture {
        self.seen.lock().expect("seen").push(request);
        Box::pin(async {
            let body: HttpBody = Box::pin(futures_util::stream::once(async { Ok(Bytes::from_static(b"{}")) }));
            Ok(HttpResponse { status: 200, headers: BTreeMap::from([("content-type".to_owned(), "application/json".to_owned())]), body })
        })
    }
}

/// The keys as the person gave them, read each time the gateway asks.
struct Held(Keys);

impl Credentials for Held {
    fn key(&self, provider: &str) -> BoxFuture<Option<String>> {
        let key = self.0.get(provider);
        Box::pin(async move { key })
    }
}

/// Tells a billing notice when a key provider's address is looked at: one per request.
struct Notes(Arc<dyn Fn(Value) + Send + Sync>);

impl Pricing for Notes {
    fn provider_local(&self, provider: &str, local: bool) {
        (self.0)(json!({"kind": "local", "provider": provider, "local": local}));
    }
}

/// The Claude plan as a seam that keeps what the gateway tells it of a session.
#[derive(Default)]
struct Claude {
    told: Arc<Mutex<Vec<String>>>,
}

impl ClaudePlan for Claude {
    fn messages(&self, _request: ClaudeRequest) -> BoxFuture<Result<ClaudeAnswer, PlanError>> {
        Box::pin(async { Err(PlanError::new(404, "not_found_error", "Not found.")) })
    }

    fn warm(&self, model: &str) -> BoxFuture<()> {
        self.told.lock().expect("told").push(format!("warm {model}"));
        Box::pin(async {})
    }

    fn set_session_policy(&self, session: &str, policy: Value) {
        self.told.lock().expect("told").push(format!("set {session} {policy}"));
    }

    fn clear_session(&self, session: &str) {
        self.told.lock().expect("told").push(format!("clear {session}"));
    }

    fn on_request(&self, _listener: RequestListener) -> Off {
        Box::new(|| {})
    }

    fn on_tool_usage(&self, _listener: UsageListener) -> Off {
        Box::new(|| {})
    }
}

struct Seen {
    events: Mutex<Vec<String>>,
}

async fn keyed_request(plans: &Plans, provider: &str) -> reqwest::Response {
    let address = plans.address().expect("a running gateway");
    reqwest::Client::new()
        .post(format!("{}/key/{provider}/chat/completions", address.base_url))
        .header("authorization", format!("Bearer {}", address.secret))
        .json(&json!({"model": "m", "messages": [{"role": "user", "content": "hi"}], "stream": false}))
        .send()
        .await
        .expect("an answer")
}

fn plans(pipe: &Pipe, keys: &Keys, billing: &Billing, order: &Arc<Seen>, logged: &Arc<Mutex<Vec<String>>>) -> Plans {
    let (order, logged) = (order.clone(), logged.clone());
    Plans::with_setup(
        GatewayOptions::default(),
        keys.clone(),
        billing.clone(),
        Arc::new(move |setup: Setup<'_>| {
            order.events.lock().expect("events").push("setup".into());
            setup.gateway.set_credentials(Arc::new(Held(setup.keys.clone())));
            // The address of the OpenAI-compatible service, as the person's settings would hold it.
            let _ = setup.gateway.keyed().settings.configure("openai-api", &json!({"baseUrl": "http://127.0.0.1:1/v1"}));
            setup.gateway.set_pricing(Arc::new(Notes(setup.tell_billing.clone())));
            let logged = logged.clone();
            setup.gateway.set_log(Arc::new(move |line| logged.lock().expect("logged").push(line.to_owned())));
        }),
    )
    .with_http(Arc::new(pipe.clone()))
}

#[tokio::test]
async fn setup_runs_once_before_anything_can_use_the_gateway() {
    let (pipe, keys, billing) = (Pipe::default(), Keys::default(), Billing::default());
    let (order, logged) = (Arc::new(Seen { events: Mutex::new(Vec::new()) }), Arc::new(Mutex::new(Vec::new())));
    let plans = Arc::new(plans(&pipe, &keys, &billing, &order, &logged));
    assert!(order.events.lock().expect("events").is_empty(), "nothing starts before it is needed");
    // Two callers at once: the one that waits sees a gateway that is already set up.
    let (a, b) = (plans.clone(), plans.clone());
    let registries = Arc::new(bk_next::registry::Registries::default());
    let (first, second) = tokio::join!(a.start(registries.clone()), b.start(registries));
    assert_eq!(first.expect("started"), second.expect("started"));
    assert_eq!(*order.events.lock().expect("events"), ["setup"]);
    keys.replace(&json!({"keys": {"openrouter": "sk-first"}}));
    keyed_request(&plans, "openrouter").await;
    let sent = pipe.seen.lock().expect("seen").last().cloned().expect("a request");
    assert_eq!(sent.headers.get("authorization").map(String::as_str), Some("Bearer sk-first"));
    plans.shutdown().await;
}

#[tokio::test]
async fn a_key_that_changes_is_used_by_the_next_request_and_shown_nowhere() {
    let (pipe, keys, billing) = (Pipe::default(), Keys::default(), Billing::default());
    let (order, logged) = (Arc::new(Seen { events: Mutex::new(Vec::new()) }), Arc::new(Mutex::new(Vec::new())));
    let plans = Arc::new(plans(&pipe, &keys, &billing, &order, &logged));
    // The keys come over the connection, as the workspace tells them.
    let (x, y) = tokio::io::duplex(4096);
    let ((xr, xw), (yr, yw)) = (tokio::io::split(x), tokio::io::split(y));
    let _role = Peer::connect(xr, xw, bk_next::served(Arc::default(), keys.clone()), Options::default());
    let workspace = Peer::connect(yr, yw, bk_ipc::Mute, Options::default());
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    for (key, expected) in [("sk-one-1111", "Bearer sk-one-1111"), ("sk-two-2222", "Bearer sk-two-2222")] {
        workspace.event(call::KEYS, &json!({"keys": {"openrouter": key}})).await.expect("told");
        eventually("the key is held", || keys.get("openrouter").as_deref() == Some(key)).await;
        let answer = keyed_request(&plans, "openrouter").await.text().await.expect("text");
        let sent = pipe.seen.lock().expect("seen").last().cloned().expect("a request");
        assert_eq!(sent.headers.get("authorization").map(String::as_str), Some(expected));
        assert!(!answer.contains("sk-"), "{answer}");
    }
    let everything = format!("{:?} {:?} {:?}", keys, logged.lock().expect("logged"), billing);
    assert!(!everything.contains("sk-one") && !everything.contains("sk-two"), "{everything}");
    plans.shutdown().await;
}

/// The workspace's side of the connection: what it is told, in order.
struct Reader(Arc<Mutex<Vec<(String, Value)>>>);

impl Handler for Reader {
    fn request(&self, call: Incoming, _cancel: CancellationToken) -> bk_ipc::BoxFuture<Result<Box<RawValue>, RpcError>> {
        Box::pin(async move { Err(RpcError::coded("UNKNOWN_METHOD", format!("Unknown method: {}", call.method))) })
    }

    fn event(&self, event: Incoming) -> bk_ipc::BoxFuture<()> {
        let told = self.0.clone();
        Box::pin(async move {
            let params: Value = serde_json::from_str(event.params.get()).unwrap_or(Value::Null);
            told.lock().expect("told").push((event.method, params));
        })
    }
}

#[tokio::test]
async fn billing_reaches_the_workspace_before_the_usage_of_its_request() {
    let (pipe, keys, billing) = (Pipe::default(), Keys::default(), Billing::default());
    let (order, logged) = (Arc::new(Seen { events: Mutex::new(Vec::new()) }), Arc::new(Mutex::new(Vec::new())));
    let plans = Arc::new(plans(&pipe, &keys, &billing, &order, &logged));
    let told = Arc::new(Mutex::new(Vec::new()));
    let (x, y) = tokio::io::duplex(1 << 16);
    let ((xr, xw), (yr, yw)) = (tokio::io::split(x), tokio::io::split(y));
    let harness = Peer::connect(xr, xw, bk_ipc::Mute, Options::default());
    let _workspace = Peer::connect(yr, yw, Reader(told.clone()), Options::default());
    let workspace = PeerWorkspace::new(harness);
    let rig = Rig::with(|options| {
        options.workspace = workspace.clone();
        options.gateway = plans.clone();
        options.billing = billing.clone();
    })
    .await;
    rig.host.gateway.start(rig.host.registries.clone()).await.expect("started");
    keys.replace(&json!({"keys": {"openai-api": "sk-bill-1"}}));
    for round in 0..20 {
        told.lock().expect("told").clear();
        keyed_request(&plans, "openai-api").await;
        // The usage the engine reports for that request comes after the gateway has seen it.
        workspace.event(Told {
            session_id: "s".into(),
            turn: "t".into(),
            kind: "assistant.usage".into(),
            data: json!({"inputTokens": 1}),
            id: None,
            agent_id: None,
        });
        workspace.fence().await;
        eventually("both arrived", || told.lock().expect("told").len() >= 2).await;
        let methods: Vec<String> = told.lock().expect("told").iter().map(|(method, _)| method.clone()).collect();
        assert_eq!(methods, [bk_proto::session::tell::BILLING, bk_proto::session::tell::EVENT], "round {round}");
        assert_eq!(told.lock().expect("told")[0].1["kind"], "local");
    }
    plans.shutdown().await;
}

#[tokio::test]
async fn a_session_policy_is_set_and_cleared_on_the_claude_plan() {
    let claude = Arc::new(Claude::default());
    let told = claude.told.clone();
    let seam = claude.clone();
    let plans = Plans::with_setup(
        GatewayOptions::default(),
        Keys::default(),
        Billing::default(),
        Arc::new(move |setup: Setup<'_>| setup.gateway.set_claude(Some(seam.clone()))),
    );
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    plans.claude_policy("chat-1", Some(&json!({"deferred": ["a"]})));
    plans.claude_policy("chat-1", None);
    plans.clear_session("chat-1");
    assert_eq!(*told.lock().expect("told"), [r#"set chat-1 {"deferred":["a"]}"#, "clear chat-1"]);
    plans.shutdown().await;
}

#[tokio::test]
async fn listing_models_only_starts_the_opencode_provider_after_opt_in() {
    struct Relay;
    impl bk_gateway::OpenCodeRelay for Relay {
        fn turn(&self, _: Value, _: bk_gateway::opencode::Emit, _: CancellationToken) -> BoxFuture<Result<(), PlanError>> {
            panic!("catalog discovery must never run a turn")
        }
    }
    let calls = Arc::new(Mutex::new(Vec::new()));
    let seen = calls.clone();
    let plans = Plans::with_setup(
        GatewayOptions::default(),
        Keys::default(),
        Billing::default(),
        Arc::new(|setup: Setup<'_>| setup.gateway.set_opencode(Some(Arc::new(Relay)))),
    )
    .with_models(
        "opencode",
        Arc::new(move |refresh| {
            seen.lock().unwrap().push(refresh);
            Box::pin(async { vec![json!({"id": "explicit-model"})] })
        }),
    );
    let rig = Rig::with(|options| options.gateway = Arc::new(plans)).await;
    for (settings, enabled) in [(json!({}), false), (json!({"enabled": ["opencode"]}), true), (json!({"disabled": ["opencode"]}), false)] {
        rig.call(call::SETTINGS, settings).await.unwrap();
        for refresh in [false, true] {
            let models = rig.call(call::MODELS, json!({"refresh": refresh})).await.unwrap();
            assert_eq!(models.as_array().unwrap().iter().any(|m| m["id"] == "explicit-model"), enabled);
        }
    }
    assert_eq!(*calls.lock().unwrap(), [false, true]);
}

#[tokio::test]
async fn the_models_of_a_plan_the_gateway_does_not_list_come_from_its_source_and_carry_their_fast_modes() {
    let claude = Arc::new(Claude::default());
    let seam = claude.clone();
    let tier: Arc<Mutex<Option<bk_next::plans::Tier>>> = Arc::new(Mutex::new(None));
    let got = tier.clone();
    let plans = Plans::with_setup(
        GatewayOptions::default(),
        Keys::default(),
        Billing::default(),
        Arc::new(move |setup: Setup<'_>| {
            setup.gateway.set_claude(Some(seam.clone()));
            *got.lock().expect("tier") = Some(setup.tier.clone());
        }),
    )
    .with_models(
        "claude",
        Arc::new(|_| {
            Box::pin(async {
                vec![json!({"id": "opus-x", "name": "Opus X", "efforts": ["low"], "fastModes": {"fast": "fast"}, "vision": true, "tools": true})]
            })
        }),
    );
    let picked = json!({"provider": "claude", "model": "opus-x"});
    let selection = picked.as_object().unwrap();
    assert!(plans.cached_connections(selection).await.is_empty());
    let models = plans.models(false, false, Default::default()).await.expect("models");
    let cached = plans.cached_connections(selection).await;
    assert!(cached.iter().flat_map(|c| &c.models).any(|m| m.id == "opus-x" && m.reasoning));
    assert!(plans.cached_connections(json!({"provider":"claude","model":"unknown"}).as_object().unwrap()).await.is_empty());
    assert!(claude.told.lock().unwrap().is_empty(), "preparing the catalog must not warm a plan");
    let opus = models.as_array().expect("a list").iter().find(|model| model["id"] == "opus-x").expect("the Claude model");
    assert_eq!((opus["provider"].as_str(), opus["source"].as_str(), opus["available"].as_bool()), (Some("claude"), Some("claude"), Some(true)));
    let tier = tier.lock().expect("tier").clone().expect("setup ran");
    assert_eq!(tier("claude", "opus-x", "fast").as_deref(), Some("fast"));
    assert_eq!(tier("claude", "opus-x", "ultra"), None);
    assert_eq!(tier("claude", "other", "fast"), None);
    plans.shutdown().await;
}

/// The network of the plans: each request is kept, and each is answered by the plan's own address.
#[derive(Clone, Default)]
struct Upstream {
    seen: Arc<Mutex<Vec<(String, String)>>>,
    /// What each POST carried.
    bodies: Arc<Mutex<Vec<String>>>,
}

impl HttpClient for Upstream {
    fn send(&self, request: HttpRequest, _cancel: CancellationToken) -> HttpFuture {
        self.seen.lock().expect("seen").push((request.method.clone(), request.url.clone()));
        if request.method == "POST" {
            self.bodies.lock().expect("bodies").push(String::from_utf8_lossy(&request.body).into_owned());
        }
        let (status, kind, text) =
            if request.method == "POST" { (200, "text/event-stream", "data: {}\n\n") } else { (404, "application/json", r#"{"error":"no list"}"#) };
        Box::pin(async move {
            let body: HttpBody = Box::pin(futures_util::stream::once(async move { Ok(Bytes::from_static(text.as_bytes())) }));
            Ok(HttpResponse { status, headers: BTreeMap::from([("content-type".to_owned(), kind.to_owned())]), body })
        })
    }
}

/// A Codex that has nothing to renew and no models: the real program is never started.
struct NoCodex;

impl bk_gateway::CodexCli for NoCodex {
    fn renew(&self) -> bk_gateway::CodexFuture<()> {
        Box::pin(async { Ok(()) })
    }

    fn models(&self) -> bk_gateway::CodexFuture<Vec<bk_gateway::ModelEntry>> {
        let model = bk_gateway::ModelEntry {
            id: "m1".into(),
            name: "M1".into(),
            context_window: Some(200_000),
            max_prompt: None,
            max_output: Some(8000),
            efforts: Vec::new(),
            default_effort: None,
            vision: false,
            tools: true,
            recommended: true,
        };
        Box::pin(async move { Ok(vec![model]) })
    }
}

/// A gateway with the ChatGPT plan signed in and an OpenAI-compatible service with a key.
fn two_plans(home: &std::path::Path, upstream: &Upstream, keys: &Keys) -> Plans {
    std::fs::write(home.join("auth.json"), json!({"tokens": {"access_token": "tok", "account_id": "a1"}}).to_string()).expect("a sign-in");
    keys.replace(&json!({"keys": {"openai-api": "sk-service-1"}}));
    Plans::with_setup(
        GatewayOptions { codex_home: Some(home.to_owned()), ..GatewayOptions::default() },
        keys.clone(),
        Billing::default(),
        Arc::new(|setup: Setup<'_>| {
            setup.gateway.set_credentials(Arc::new(Held(setup.keys.clone())));
            let _ = setup.gateway.keyed().settings.configure("openai-api", &json!({"baseUrl": "https://service.test/v1"}));
        }),
    )
    .with_http(Arc::new(upstream.clone()))
    .with_codex(Arc::new(NoCodex))
}

fn entry(owner: u64, bridge: &str, routes: &[(String, String)]) -> bk_next::registry::SessionEntry {
    bk_next::registry::SessionEntry {
        owner,
        bridge: bridge.into(),
        prompt: "The session prompt.".into(),
        compaction_prompt: String::new(),
        code_mode: false,
        routes: routes.iter().cloned().collect(),
        max_output_tokens: None,
        allowed_plan_tools: None,
        output_schema: None,
        denied_native_tools: None,
        can_warm: Arc::new(|| false),
        on_warm: None,
        history: None,
    }
}

async fn session_request(plans: &Plans, path: &str, engine: &str, body: &Value) -> reqwest::Response {
    let address = plans.address().expect("a running gateway");
    reqwest::Client::new()
        .post(format!("{}{path}", address.base_url))
        .header("authorization", format!("Bearer {}", address.secret))
        .header("x-opencode-session-id", engine)
        .json(body)
        .send()
        .await
        .expect("an answer")
}

#[tokio::test]
async fn a_session_reaches_the_upstream_of_the_plan_its_model_names_with_two_plans_in_one_gateway() {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let plans = two_plans(home.path(), &upstream, &keys);
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    let routes_of = |connections: Vec<bk_next::gateway::Connection>| -> Vec<(String, String)> {
        connections.into_iter().map(|connection| (connection.name, connection.path)).collect()
    };
    let chatgpt = routes_of(
        plans.connections(json!({"model": "gpt-6", "source": "chatgpt", "fastMode": "fast"}).as_object().expect("a map")).await.expect("connections"),
    );
    let service = routes_of(plans.connections(json!({"model": "x", "source": "openai-api"}).as_object().expect("a map")).await.expect("connections"));
    // The route is the connection's own path at the gateway, not the engine's name for it.
    assert_eq!(chatgpt, [("botkins-chatgpt".to_owned(), "/chatgpt/fast".to_owned())]);
    assert_eq!(service, [("botkins-openai-api-responses".to_owned(), "/key/openai-api".to_owned())]);
    plans.registered("eng-a", &entry(1, "botkins-aaaaaaaaaaaaaaaa", &chatgpt), "botkins-chatgpt");
    plans.registered("eng-b", &entry(2, "botkins-bbbbbbbbbbbbbbbb", &service), "botkins-openai-api-responses");

    let system = "<<botkins-session-prompt>>";
    let responses =
        json!({"model": "gpt-6", "instructions": system, "input": [{"role": "user", "content": [{"type": "input_text", "text": "hi"}]}], "stream": true});
    let chat = json!({"model": "x", "stream": true, "messages": [{"role": "system", "content": system}, {"role": "user", "content": "hi"}]});
    assert_eq!(session_request(&plans, "/botkins/c/botkins-chatgpt/responses", "eng-a", &responses).await.status(), 200);
    assert_eq!(session_request(&plans, "/botkins/c/botkins-openai-api-responses/chat/completions", "eng-b", &chat).await.status(), 200);
    let posted: Vec<String> = upstream.seen.lock().expect("seen").iter().filter(|(method, _)| method == "POST").map(|(_, url)| url.clone()).collect();
    assert_eq!(posted, ["https://chatgpt.com/backend-api/codex/responses", "https://service.test/v1/chat/completions"]);
    // A session asks only on the connection it was given.
    assert_eq!(session_request(&plans, "/botkins/c/botkins-openai-api-responses/chat/completions", "eng-a", &chat).await.status(), 404);
    assert_eq!(session_request(&plans, "/botkins/c/botkins-chatgpt/responses", "eng-b", &responses).await.status(), 404);
    assert_eq!(upstream.seen.lock().expect("seen").iter().filter(|(method, _)| method == "POST").count(), 2, "nothing else went out");
    plans.shutdown().await;
}

/// What a chat needs of a plan whose models the gateway doesn't list itself: a Claude plan's come
/// from Claude Code, GitHub Copilot's from its runtime.
#[tokio::test]
async fn a_plan_that_lists_its_models_elsewhere_gives_a_chat_its_connection_with_them() {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let asked = Arc::new(Mutex::new(0));
    let count = asked.clone();
    let list = |models: Value| {
        move |_refresh: bool| -> bk_ipc::BoxFuture<Vec<Value>> {
            let models = models.as_array().cloned().unwrap_or_default();
            Box::pin(async move { models })
        }
    };
    let claude = list(json!([
        {"id": "opus", "name": "Claude Opus", "efforts": ["low", "high"], "vision": true, "contextWindow": 1_000_000, "maxOutput": 64_000},
        {"id": "haiku", "name": "Claude Haiku", "efforts": [], "contextWindow": 200_000}
    ]));
    let copilot =
        list(json!([{"id": "claude-sonnet-5", "name": "Claude Sonnet 5"}, {"id": "gpt-6", "name": "GPT-6"}, {"id": "gemini-4-pro", "name": "Gemini"}]));
    let plans = two_plans(home.path(), &upstream, &keys)
        .with_models(
            "claude",
            Arc::new(move |refresh| {
                *count.lock().expect("count") += 1;
                claude(refresh)
            }),
        )
        .with_models("copilot", Arc::new(copilot));
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    let choice = |model: Value| model.as_object().expect("a map").clone();

    let haiku = choice(json!({"provider": "claude", "model": "haiku", "sessionId": "chat 1"}));
    assert_eq!(plans.connection_of(&haiku).await.expect("a name").as_deref(), Some("botkins-claude"));
    let found = plans.connections(&haiku).await.expect("connections");
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].name.as_str(), found[0].path.as_str()), ("botkins-claude", "/claude/s/chat%201"));
    assert_eq!(found[0].wire, Some(bk_next::gateway::Wire::AnthropicMessages));
    let facts: Vec<_> = found[0].models.iter().map(|model| (model.id.as_str(), model.context_window, model.reasoning)).collect();
    assert_eq!(facts, [("opus", Some(1_000_000), true), ("haiku", Some(200_000), false)]);
    // One that isn't on the list (it couldn't be read just now) is offered all the same, and the list isn't asked for again.
    let other = plans.connections(&choice(json!({"provider": "claude", "model": "claude-next"}))).await.expect("connections");
    assert!(other[0].models.iter().any(|model| model.id == "claude-next"));
    assert_eq!(*asked.lock().expect("count"), 1);

    // Copilot's models speak three APIs, so they are on three connections.
    let copilot = |model: &str| choice(json!({"provider": "copilot", "model": model}));
    for (model, name) in [("claude-sonnet-5", "botkins-copilot-claude"), ("gpt-6", "botkins-copilot"), ("gemini-4-pro", "botkins-copilot-chat")] {
        assert_eq!(plans.connection_of(&copilot(model)).await.expect("a name").as_deref(), Some(name), "{model}");
        let found = plans.connections(&copilot(model)).await.expect("connections");
        let own = found.iter().find(|connection| connection.name == name).expect("its connection");
        assert_eq!((own.path.as_str(), own.models[0].id.as_str()), ("/copilot", model));
    }
    // A choice from before names its connection only.
    let old = plans.connection_of(&choice(json!({"model": "gpt-6", "source": "chatgpt"}))).await.expect("a name");
    assert_eq!(old.as_deref(), Some("botkins-chatgpt"));
    plans.shutdown().await;
}

#[tokio::test]
async fn a_session_opened_through_the_host_starts_the_gateway_once_before_its_address_is_needed() {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let started = Arc::new(Mutex::new(0));
    let plans = {
        std::fs::write(home.path().join("auth.json"), json!({"tokens": {"access_token": "tok", "account_id": "a1"}}).to_string()).expect("a sign-in");
        let counted = started.clone();
        Arc::new(
            Plans::with_setup(
                GatewayOptions { codex_home: Some(home.path().to_owned()), ..GatewayOptions::default() },
                keys.clone(),
                Billing::default(),
                Arc::new(move |_: Setup<'_>| *counted.lock().expect("count") += 1),
            )
            .with_http(Arc::new(upstream.clone()))
            .with_codex(Arc::new(NoCodex)),
        )
    };
    let rig = Rig::with(|options| options.gateway = plans.clone()).await;
    assert!(plans.address().is_none(), "nothing runs before it is needed");
    // Two ask for the engine at once: the gateway starts once, and both find it.
    let (first, second) = tokio::join!(rig.host.server(), rig.host.server());
    assert!(first.is_ok() && second.is_ok(), "{:?} {:?}", first.err(), second.err());
    assert!(plans.address().is_some());
    assert_eq!(*started.lock().expect("count"), 1);
    plans.shutdown().await;
}

#[tokio::test]
async fn a_chat_opened_through_the_host_on_the_real_plans_is_served_on_its_own_route() {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let plans = Arc::new(two_plans(home.path(), &upstream, &keys));
    let rig = Rig::with(|options| options.gateway = plans.clone()).await;
    rig.open("chat-p").await;
    rig.fake.script(reply("Hello."));
    assert_eq!(rig.send("chat-p", "t1", "hi").await.expect("a reply").text, "Hello.");
    let engine_id = rig.host.session("chat-p").expect("a session").reference().expect("the engine's id");
    let entry = rig.host.registries.sessions.get(&engine_id).expect("registered");
    assert_eq!(entry.routes.get("botkins-chatgpt").map(String::as_str), Some("/chatgpt"));
    // The engine's own request on its connection reaches the plan, which the gateway found by the session.
    let system = "<<botkins-session-prompt>>";
    let body = json!({"model": "m1", "instructions": system, "input": [{"role": "user", "content": [{"type": "input_text", "text": "hi"}]}], "stream": true});
    assert_eq!(session_request(&plans, "/botkins/c/botkins-chatgpt/responses", &engine_id, &body).await.status(), 200);
    assert!(upstream.seen.lock().expect("seen").iter().any(|(_, url)| url == "https://chatgpt.com/backend-api/codex/responses"));
    plans.shutdown().await;
}

/// Which comes first when the models are asked for and when the first chat is used.
#[derive(Clone, Copy)]
enum Order {
    ModelsFirst,
    ChatFirst,
    TogetherAtOnce,
}

/// A chat on the real plans whose tool result holds a secret goes on to the plan with the secret hidden: the gateway
/// was given the host's result filters whichever came first, binding for `plans.models` or the first chat.
async fn a_tool_continuation_is_checked_and_sent(order: Order) {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let plans = Arc::new(two_plans(home.path(), &upstream, &keys));
    let rig = Rig::with(|options| options.gateway = plans.clone()).await;
    rig.call(call::SECRETS, json!({"texts": ["hunter2-hunter2"]})).await.expect("set");
    let chat = async {
        rig.open("chat-o").await;
        rig.fake.script(reply("Hello."));
        rig.send("chat-o", "t1", "hi").await.expect("a reply");
    };
    match order {
        Order::ModelsFirst => {
            plans.models(false, false, Default::default()).await.expect("models");
            assert!(plans.address().is_some(), "the models bound the gateway");
            chat.await;
        }
        Order::ChatFirst => {
            chat.await;
            plans.models(false, false, Default::default()).await.expect("models");
        }
        Order::TogetherAtOnce => {
            let (models, ()) = tokio::join!(plans.models(false, false, Default::default()), chat);
            models.expect("models");
        }
    }
    let engine_id = rig.host.session("chat-o").expect("a session").reference().expect("the engine's id");
    let body = json!({
        "model": "m1",
        "instructions": "<<botkins-session-prompt>>",
        "stream": true,
        "input": [
            {"role": "user", "content": [{"type": "input_text", "text": "hi"}]},
            {"type": "function_call", "call_id": "c1", "name": "read", "arguments": "{}"},
            {"type": "function_call_output", "call_id": "c1", "output": "password hunter2-hunter2"}
        ]
    });
    let answer = session_request(&plans, "/botkins/c/botkins-chatgpt/responses", &engine_id, &body).await;
    let status = answer.status();
    assert_eq!(status, 200, "{}", answer.text().await.unwrap_or_default());
    let sent = upstream.bodies.lock().expect("bodies").clone();
    assert_eq!(sent.len(), 1, "the request went on once");
    assert!(sent[0].contains("function_call_output") && !sent[0].contains("hunter2-hunter2"), "{}", sent[0]);
    plans.shutdown().await;
}

#[tokio::test]
async fn a_tool_continuation_is_checked_when_the_models_were_asked_before_the_first_chat() {
    a_tool_continuation_is_checked_and_sent(Order::ModelsFirst).await;
}

#[tokio::test]
async fn a_tool_continuation_is_checked_when_the_first_chat_came_before_the_models() {
    a_tool_continuation_is_checked_and_sent(Order::ChatFirst).await;
}

#[tokio::test]
async fn a_tool_continuation_is_checked_when_the_models_and_the_first_chat_start_at_once() {
    a_tool_continuation_is_checked_and_sent(Order::TogetherAtOnce).await;
}

/// A plan's model source that holds its answer when told to (desktop/test/session-catalog.test.mjs).
#[derive(Default)]
struct Listing {
    ids: Mutex<Vec<&'static str>>,
    gate: Mutex<Option<Arc<tokio::sync::Semaphore>>>,
    asked: Mutex<usize>,
}

impl Listing {
    fn says(&self, ids: &[&'static str]) {
        *self.ids.lock().expect("ids") = ids.to_vec();
    }

    fn hold(&self) {
        *self.gate.lock().expect("gate") = Some(Arc::new(tokio::sync::Semaphore::new(0)));
    }

    fn release(&self) {
        if let Some(gate) = self.gate.lock().expect("gate").take() {
            gate.close();
        }
    }

    fn asked(&self) -> usize {
        *self.asked.lock().expect("asked")
    }

    fn source(self: &Arc<Self>) -> bk_next::plans::ModelSource {
        let listing = self.clone();
        Arc::new(move |_| {
            let listing = listing.clone();
            Box::pin(async move {
                *listing.asked.lock().expect("asked") += 1;
                let gate = listing.gate.lock().expect("gate").clone();
                if let Some(gate) = gate {
                    let _ = gate.acquire().await;
                }
                listing.ids.lock().expect("ids").iter().map(|id| json!({"id": id, "name": id, "efforts": []})).collect()
            })
        })
    }
}

/// The models a chat on `model` of Claude opens with.
async fn opened(plans: &Plans, model: &str) -> Vec<String> {
    let choice = json!({"provider": "claude", "model": model});
    let found = plans.connections(choice.as_object().expect("a map")).await.expect("connections");
    found[0].models.iter().map(|model| model.id.clone()).collect()
}

/// Makes what was listed before old.
async fn age() {
    tokio::time::pause();
    tokio::time::advance(std::time::Duration::from_secs(61)).await;
    tokio::time::resume();
}

#[tokio::test]
async fn a_chat_opens_on_an_aged_list_and_has_it_read_again_behind_it() {
    let (home, upstream, keys) = (tempfile::tempdir().expect("a folder"), Upstream::default(), Keys::default());
    let listing = Arc::new(Listing::default());
    listing.says(&["opus"]);
    let plans = two_plans(home.path(), &upstream, &keys).with_models("claude", listing.source());
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    let soon = std::time::Duration::from_millis(100);

    assert_eq!(opened(&plans, "opus").await, ["opus"]);
    assert_eq!((opened(&plans, "opus").await, listing.asked()), (vec!["opus".to_owned()], 1), "a fresh list isn't asked for again");

    age().await;
    listing.says(&["opus", "haiku"]);
    listing.hold();
    assert_eq!(opened(&plans, "opus").await, ["opus"]);
    assert_eq!(opened(&plans, "opus").await, ["opus"]);
    listing.release();
    // Reading it took one request for both chats, and the next one has it.
    tokio::time::sleep(soon).await;
    assert_eq!((opened(&plans, "opus").await, listing.asked()), (vec!["opus".to_owned(), "haiku".to_owned()], 2));

    // A list without the chat's model is waited for.
    age().await;
    listing.says(&["opus", "haiku", "sonnet"]);
    listing.hold();
    {
        let mut chat = Box::pin(opened(&plans, "sonnet"));
        assert!(tokio::time::timeout(soon, &mut chat).await.is_err(), "the last list doesn't have it");
        listing.release();
        assert_eq!(chat.await, ["opus", "haiku", "sonnet"]);
    }

    // A source that can't be read keeps what it said, and the next chat waits for it.
    age().await;
    listing.says(&[]);
    assert_eq!(opened(&plans, "opus").await, ["opus", "haiku", "sonnet"]);
    tokio::time::sleep(soon).await;
    age().await;
    listing.says(&["opus"]);
    listing.hold();
    let mut chat = Box::pin(opened(&plans, "opus"));
    assert!(tokio::time::timeout(soon, &mut chat).await.is_err(), "the last read failed");
    listing.release();
    assert_eq!(chat.await, ["opus"]);

    // After another sign-in the last list opens no chat, however young it is.
    plans.forget_models(&["claude".to_owned()]);
    listing.says(&["opus", "theirs"]);
    listing.hold();
    let mut chat = Box::pin(opened(&plans, "opus"));
    assert!(tokio::time::timeout(soon, &mut chat).await.is_err(), "it is waited for");
    listing.release();
    assert_eq!(chat.await, ["opus", "theirs"]);
    plans.shutdown().await;
}

#[tokio::test]
async fn opening_a_chat_on_a_claude_model_starts_claude_code() {
    let claude = Arc::new(Claude::default());
    let told = claude.told.clone();
    let seam = claude.clone();
    let plans = Plans::with_setup(
        GatewayOptions::default(),
        Keys::default(),
        Billing::default(),
        Arc::new(move |setup: Setup<'_>| setup.gateway.set_claude(Some(seam.clone()))),
    );
    plans.start(Arc::new(bk_next::registry::Registries::default())).await.expect("started");
    // Looking a connection up opens nothing.
    let haiku = json!({"provider": "claude", "model": "haiku"}).as_object().expect("a map").clone();
    plans.connection_of(&haiku).await.expect("a name");
    plans.connections(&haiku).await.expect("the connections");
    for _ in 0..200 {
        if !told.lock().expect("told").is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(*told.lock().expect("told"), ["warm haiku"]);
    plans.shutdown().await;
}

#[tokio::test]
async fn a_headless_start_uses_the_configured_model_without_asking_a_server() {
    let pipe = Pipe::default();
    let plans = Plans::with_setup(
        GatewayOptions::default(),
        Keys::default(),
        Billing::default(),
        Arc::new(|setup: Setup<'_>| {
            setup
                .gateway
                .keyed()
                .settings
                .configure(
                    "openai-api",
                    &json!({
                        "baseUrl":"http://127.0.0.1:1/v1", "api":"responses",
                        "models":[{"id":"local-test", "efforts":["medium"], "contextWindow": 65000}]
                    }),
                )
                .unwrap();
        }),
    )
    .with_http(Arc::new(pipe.clone()));
    let selected = json!({"provider":"openai-api","model":"local-test"});
    let catalog = plans.cached_connections(selected.as_object().unwrap()).await;
    let found = catalog.iter().find(|connection| connection.wire == Some(bk_next::gateway::Wire::Responses)).unwrap();
    assert_eq!(found.models[0].id, "local-test");
    assert_eq!(found.models[0].context_window, Some(65000));
    assert!(found.models[0].reasoning);
    assert!(pipe.seen.lock().unwrap().is_empty());
    plans.shutdown().await;
}
