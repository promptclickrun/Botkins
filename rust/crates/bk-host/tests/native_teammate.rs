//! Real worker turn, native history IPC and loopback provider. Only the leader's
//! choice of tool and the provider's replies are scripted.
use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use axum::{Router, body::Bytes, routing::post};
use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Begin, Headless, Opening, Registry, Turn, Workspace};
use bk_engine::{Harness, TurnEngine};
use bk_ipc::{BoxFuture, Handler, Incoming, Mute, Options, Peer, RpcError, reply};
use bk_next::{
    gateway::{Address, Connection, ModelFacts, Scripted, Wire},
    workspace::PeerWorkspace,
};
use bk_proto::session::{ask, call};
use bk_state::{Bot, Chat, Docs, Message, Run};
use bk_teamwork::{Hub, port::Ports};
use parking_lot::Mutex;
use serde_json::value::RawValue;
use tokio::{
    net::TcpListener,
    sync::{Barrier, Notify},
    time::timeout,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Native(OnceLock<Arc<bk_next::Host>>, OnceLock<Desk>);

impl Harness for Native {
    fn call(&self, method: &'static str, params: Value, cancel: CancellationToken) -> BoxFuture<Result<Value, RpcError>> {
        let host = self.0.get().unwrap().clone();
        let pending = (method == call::OPEN).then(|| self.1.get().unwrap().clone());
        Box::pin(async move {
            if let Some(Desk(engine, ws)) = pending {
                // Before OPEN confirms which harness owns this session, a
                // legacy request must not expose the stored helper exchange.
                let (engine, ws) = (engine.upgrade().unwrap(), ws.upgrade().unwrap());
                let old = json!({"sessionId":params["spec"]["sessionId"]});
                assert_eq!(engine.asked(&ws, ask::HISTORY, old, cancel.clone()).await?, json!([]));
            }
            bk_next::dispatch(&host, method, params, cancel).await.map_err(Into::into)
        })
    }
}

#[derive(Clone)]
struct Desk(Weak<TurnEngine>, Weak<Workspace>);

impl Handler for Desk {
    fn request(&self, call: Incoming, cancel: CancellationToken) -> BoxFuture<Result<Box<RawValue>, RpcError>> {
        let (engine, ws) = (self.0.upgrade(), self.1.upgrade());
        Box::pin(async move {
            let (Some(engine), Some(ws)) = (engine, ws) else { return Err(RpcError::disconnected()) };
            reply(&engine.asked(&ws, &call.method, call.parse()?, cancel).await?)
        })
    }

    fn event(&self, event: Incoming) -> BoxFuture<()> {
        let (engine, ws) = (self.0.upgrade(), self.1.upgrade());
        Box::pin(async move {
            if let (Some(engine), Some(ws)) = (engine, ws) {
                engine.heard(&ws, &event.method, event.parse().unwrap()).await;
            }
        })
    }
}

fn answer(text: &str) -> String {
    let item = json!({"type":"message","id":"m","role":"assistant","status":"completed","content":[{"type":"output_text","text":text}]});
    let delta = json!({"type":"response.output_text.delta","output_index":0,"delta":text});
    let end = json!({"type":"response.completed","response":{"status":"completed","model":"m1","output":[item],
        "usage":{"input_tokens":20,"output_tokens":4,"input_tokens_details":{"cached_tokens":8}}}});
    format!("data: {delta}\n\ndata: {end}\n\n")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_worker_gets_only_its_own_asks_and_loses_access_on_revocation() {
    let dir = tempfile::tempdir().unwrap();
    let ws = Workspace::open(Opening {
        dir: dir.path().into(),
        version: "1.0.0".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .unwrap();
    let native = Arc::new(Native::default());
    let mut registry = Registry::default();
    let engine = bk_engine::install(&ws, &mut registry, native.clone());
    let hub = Hub::new(Ports { engine: engine.clone(), ..Ports::default() });
    hub.install(&ws, &mut registry);
    ws.set_registry(registry);
    let (a, b) = tokio::io::duplex(64 * 1024);
    let (read, write) = tokio::io::split(a);
    let desk = Desk(Arc::downgrade(&engine), Arc::downgrade(&ws));
    assert!(native.1.set(desk.clone()).is_ok());
    let _desk = Peer::connect(read, write, desk, Options::default());
    let (read, write) = tokio::io::split(b);
    let peer = PeerWorkspace::new(Peer::connect(read, write, Mute, Options::default()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = Address { base_url: format!("http://{}", listener.local_addr().unwrap()), secret: "fixture-only".into() };
    let gateway = Arc::new(Scripted::new(
        address,
        vec![Connection {
            name: "chatgpt".into(),
            display: None,
            wire: Some(Wire::Responses),
            path: "/chatgpt/s/chat".into(),
            models: vec![ModelFacts {
                id: "m1".into(),
                name: None,
                input: vec!["text".into()],
                reasoning: true,
                max_tokens: Some(8000),
                context_window: Some(200_000),
                max_prompt: None,
            }],
        }],
    ));
    let host = bk_next::Host::new(bk_next::Options::native(dir.path().join("runtime"), peer, gateway)).await.unwrap();
    assert!(native.0.set(host.clone()).is_ok());
    let requests = Arc::new(Mutex::new(Vec::new()));
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let together = Arc::new(Barrier::new(2));
    let serve = {
        let (requests, started, release) = (requests.clone(), started.clone(), release.clone());
        move |bytes: Bytes| {
            let (requests, together, started, release) = (requests.clone(), together.clone(), started.clone(), release.clone());
            async move {
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                let current = body["input"].as_array().unwrap().last().unwrap().to_string();
                requests.lock().push(body);
                let text = if current.contains("amber-one") {
                    together.wait().await;
                    "Worker A"
                } else if current.contains("violet-two") {
                    together.wait().await;
                    "Worker B"
                } else if current.contains("recall-the-code") {
                    "Worker recalled"
                } else if current.contains("remember-orchid") {
                    "Worker remembered"
                } else if current.contains("withdraw-request") {
                    started.notify_one();
                    release.notified().await;
                    "Revoked answer"
                } else {
                    "Unexpected request"
                };
                ([("content-type", "text/event-stream")], answer(text))
            }
        }
    };
    let app = Router::new().route("/botkins/c/chatgpt/responses", post(serve));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let turn = Turn::new(&ws, Begin { chat_id: "c".into(), run_id: "r".into(), bot_id: "scout".into(), ..Begin::default() });
    {
        let mut state = ws.write();
        *state.settings_mut() =
            json!({"model":{"provider":"chatgpt","model":"m1","source":"chatgpt"},"approval":"ask","providers":{"chatgpt":{"enabled":true}}});
        for (id, name) in [("scout", "Scout"), ("rowan", "Rowan")] {
            state.bots_mut().push(Bot { id: id.into(), name: name.into(), instructions: Some(format!("You are {name}.")), ..Bot::default() });
        }
        let mut chat = Chat { id: "c".into(), bot_id: "scout".into(), ..Chat::default() };
        chat.messages.push(Message { role: "assistant".into(), text: Some("Leader private answer".into()), ..Message::default() });
        chat.messages.push(Message { role: "user".into(), run_id: Some("r".into()), text: Some("Leader private prompt".into()), ..Message::default() });
        chat.extra.put("compacted", json!({"through":1,"text":"Leader private summary"}));
        state.add_chat(chat);
        state.add_run(Run { id: "r".into(), chat_id: "c".into(), bot_id: Some("scout".into()), status: "Working".into(), ..Run::default() });
        assert!(ws.active.begin(&mut state, &turn));
    }
    let ask = |session: &str, message: &'static str| {
        let args = json!({"teammate":"@Rowan","session":session,"message":message});
        hub.ask(&ws, &turn, message, args)
    };
    timeout(Duration::from_secs(20), async {
        assert!(ask("chat", "remember-orchid").await.unwrap().contains("Worker remembered"));
        assert!(ask("chat", "recall-the-code").await.unwrap().contains("Worker recalled"));
        let (first, second) = tokio::join!(ask("fresh", "amber-one"), ask("fresh", "violet-two"));
        assert!(first.unwrap().contains("Worker A"));
        assert!(second.unwrap().contains("Worker B"));
        {
            let mut state = ws.write();
            state.run_mut("r").unwrap().task_id = Some("old".to_string());
            state.docs_mut(Docs::Tasks).push(json!({"id":"old","title":"Review"}));
        }
        let forget = async {
            started.notified().await;
            let mut state = ws.write();
            state.docs_mut(Docs::Tasks).clear();
            hub.forget_scoped(&ws, &mut state, Some("task"), Some("old"), None);
            state.run_mut("r").unwrap().task_id = None;
            release.notify_one();
        };
        let (result, ()) = tokio::join!(ask("task", "withdraw-request-for-task"), forget);
        assert!(result.is_err(), "{result:?}");
        assert!(ws.read().key("scopedHelpers").as_object().is_none_or(|kept| kept.is_empty()));
        let revoke = async {
            started.notified().await;
            // An old ask cannot send a callback to this newer use of the session.
            let (session, prior) = {
                let state = ws.read();
                let session = bk_teamwork::teamwork::helper_session_id(state.chat("c").unwrap(), "rowan");
                let prior = state.run("r").unwrap().extra.list("teamwork")[0].text("id").unwrap().to_owned();
                (session, prior)
            };
            for (method, stale) in [
                (ask::STARTED, json!({"sessionId":session,"turn":prior,"callId":"stale","name":"read"})),
                (ask::HISTORY, json!({"sessionId":session,"turn":prior,"nativeHistory":true})),
                (ask::HISTORY, json!({"sessionId":session,"nativeHistory":true})),
                (ask::HISTORY, json!({"sessionId":session,"nativeHistory":false})),
                (ask::HISTORY, json!({"sessionId":session,"nativeHistory":true,"manual":true})),
                (ask::HISTORY, json!({"sessionId":session})),
                (ask::MCP_AUTH, json!({"sessionId":session,"turn":prior,"request":{}})),
                (ask::MCP_AUTH, json!({"sessionId":session,"request":{}})),
            ] {
                let error = engine.asked(&ws, method, stale, CancellationToken::new()).await.unwrap_err();
                assert_eq!(error.code.as_deref(), Some("ACCESS_CHANGED"), "{method}");
            }
            ws.write().bot_mut("rowan").unwrap().hidden = Some(true);
            release.notify_one();
        };
        let (result, ()) = tokio::join!(ask("chat", "withdraw-request"), revoke);
        assert!(result.is_err(), "{result:?}");
        assert!(ask("fresh", "no-longer-authorized").await.is_err());
    })
    .await
    .expect("the workers must reach the provider");
    {
        let requests = requests.lock();
        assert_eq!(requests.len(), 6);
        for request in requests.iter() {
            let input = request["input"].to_string();
            assert!(!input.contains("Leader private"), "{input}");
        }
        let follow = requests[1]["input"].to_string();
        assert!(follow.contains("remember-orchid") && follow.contains("Worker remembered"), "{follow}");
        for fresh in &requests[2..4] {
            let text = fresh["input"].to_string();
            assert!(text.contains("amber-one") ^ text.contains("violet-two"), "{text}");
            assert!(!text.contains("orchid") && !text.contains("Worker remembered"), "{text}");
        }
        let state = ws.read();
        let kept = state.chat("c").unwrap().extra.at("helpers").at("rowan").list("messages");
        assert_eq!(kept.len(), 4);
        assert!(!state.run("r").unwrap().extra.at("teamwork").to_string().contains("Revoked answer"));
    }
    host.shutdown().await;
    server.abort();
    ws.store().settle().await;
}
