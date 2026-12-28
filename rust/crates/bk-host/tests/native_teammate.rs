//! Real worker turn, native history IPC and loopback provider. Only the leader's
//! choice of tool and the provider's replies are scripted.
use std::{
    sync::{Arc, OnceLock, Weak},
    time::Duration,
};

use axum::{Router, body::Bytes, routing::post};
use bk_base::{Json, JsonMut, Value, json};
use bk_core::{Args, Begin, Call, Caller, Headless, Opening, Registry, Turn, Workspace};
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

struct Workers {
    _dir: tempfile::TempDir,
    _desk: Peer,
    ws: Arc<Workspace>,
    engine: Arc<TurnEngine>,
    hub: Arc<Hub>,
    host: Arc<bk_next::Host>,
    turn: Arc<Turn>,
    listener: TcpListener,
}

async fn workers() -> Workers {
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
    Workers { _dir: dir, _desk, ws, engine, hub, host, turn, listener }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_worker_gets_only_its_own_asks_and_loses_access_on_revocation() {
    let Workers { _dir, _desk, ws, engine, hub, host, turn, listener } = workers().await;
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

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn native_delegates_return_before_completion_and_only_continue_the_selected_thread() {
    let Workers { _dir, _desk, ws, engine: _engine, hub, host, turn, listener } = workers().await;
    let (started, release) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
    let requests = Arc::new(Mutex::new(Vec::<Value>::new()));
    let serve = {
        let (started, release, requests) = (started.clone(), release.clone(), requests.clone());
        move |bytes: Bytes| {
            let (started, release, requests) = (started.clone(), release.clone(), requests.clone());
            async move {
                let body: Value = serde_json::from_slice(&bytes).unwrap();
                let current = body["input"].as_array().unwrap().last().unwrap().to_string();
                requests.lock().push(body);
                let released = release.notified();
                started.notify_one();
                released.await;
                let reply = if current.contains("orchid-part") {
                    "Rowan kept orchid"
                } else if current.contains("fern-part") {
                    "Rowan kept fern"
                } else if current.contains("recall-first") {
                    "Rowan recalled orchid"
                } else if current.contains("shared-anchor") {
                    "Rowan kept spruce"
                } else if current.contains("shared-edit") {
                    "Rowan updated spruce"
                } else if current.contains("shared-recall") {
                    "Rowan recalled spruce"
                } else {
                    "Must never be delivered"
                };
                ([("content-type", "text/event-stream")], answer(reply))
            }
        }
    };
    let app = Router::new().route("/botkins/c/chatgpt/responses", post(serve));
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let delegate = |args: Value| {
        let (hub, ws, turn) = (hub.clone(), ws.clone(), turn.clone());
        async move {
            let reply = hub.delegate(&ws, &turn, &bk_base::uuid(), args).await.unwrap();
            serde_json::from_str::<Value>(&reply).unwrap()
        }
    };
    let inspect = |job: &Value| delegate(json!({"action":"inspect","job_id":job["job_id"]}));
    let wait = |job: &Value| {
        let id = job.filled("job_id").unwrap().to_owned();
        let hub = hub.clone();
        async move {
            while hub.children.has(&id) {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        }
    };
    timeout(Duration::from_secs(20), async {
        // The provider cannot answer while the gate is closed. A blocking
        // start would therefore fail rather than pass by a timing accident.
        let first = delegate(json!({"teammate":"@Rowan","message":"orchid-part"})).await;
        started.notified().await;
        assert_eq!(first["status"], "running");
        assert_eq!(inspect(&first).await["status"], "running");
        let second = delegate(json!({"action":"start","teammate":"@Rowan","message":"fern-part"})).await;
        started.notified().await;
        assert_ne!(first.filled("thread_id").unwrap(), second.filled("thread_id").unwrap());
        assert_ne!(first.filled("job_id").unwrap(), second.filled("job_id").unwrap());
        assert_eq!(inspect(&second).await["status"], "running");
        release.notify_waiters();
        tokio::join!(wait(&first), wait(&second));
        let answer = inspect(&first).await;
        assert_eq!(answer["status"], "completed");
        assert!(answer.to_string().contains("Rowan kept orchid"), "{answer}");
        assert!(!answer.to_string().contains("fern"));
        assert!(inspect(&second).await.to_string().contains("Rowan kept fern"));
        let continued = delegate(json!({"action":"continue","thread_id":first["thread_id"],"message":"recall-first"})).await;
        assert_eq!(continued["thread_id"], first["thread_id"]);
        assert_ne!(continued["job_id"], first["job_id"]);
        started.notified().await;
        release.notify_waiters();
        wait(&continued).await;
        assert_eq!(inspect(&continued).await["status"], "completed");
        // Sharing is opt-in. A chat-scoped thread can see neither of the
        // default threads, but a second request in the chat gets its history.
        let chat = delegate(json!({"session":"chat","teammate":"@Rowan","message":"shared-anchor"})).await;
        assert_ne!(chat["thread_id"], first["thread_id"]);
        assert_ne!(chat["thread_id"], second["thread_id"]);
        started.notified().await;
        let live = hub.children.get(chat.filled("job_id").unwrap()).unwrap();
        while live.turn.state().steer.is_none() {
            tokio::task::yield_now().await;
        }
        let added = ws
            .call(Call {
                ws: ws.clone(),
                method: "messageWorker".into(),
                args: Args(vec![json!("c"), chat["job_id"].clone(), json!("shared-edit")]),
                caller: Caller::local(),
                cancel: CancellationToken::new(),
            })
            .await
            .unwrap();
        assert_eq!(added["delivery"], "steer");
        assert_eq!(added["job_id"], chat["job_id"]);
        release.notify_waiters();
        started.notified().await;
        release.notify_waiters();
        wait(&chat).await;
        assert!(inspect(&chat).await["reply"].as_str().unwrap().contains("Rowan updated spruce"));
        let recall = delegate(json!({"session":"chat","teammate":"@Rowan","message":"shared-recall"})).await;
        assert_eq!(recall["thread_id"], chat["thread_id"]);
        started.notified().await;
        // Delayed delivery for the first use of this shared session cannot
        // steer the later job or invoke hooks for it.
        let session = bk_teamwork::teamwork::helper_session_id(ws.read().chat("c").unwrap(), "rowan");
        for turn_id in [chat["job_id"].clone(), Value::Null] {
            let stale = json!({"sessionId":session,"turn":turn_id,"message":{"prompt":"wrong-job","attachments":[]}});
            assert_eq!(bk_next::dispatch(&host, call::STEER, stale, CancellationToken::new()).await.unwrap(), false);
        }
        release.notify_waiters();
        wait(&recall).await;
        assert_eq!(inspect(&recall).await["reply"], "Rowan recalled spruce");
        let stopping = delegate(json!({"teammate":"@Rowan","message":"stop-before-output"})).await;
        started.notified().await;
        delegate(json!({"action":"cancel","job_id":stopping["job_id"]})).await;
        release.notify_waiters();
        wait(&stopping).await;
        assert_eq!(inspect(&stopping).await["status"], "cancelled");
        let revoked = delegate(json!({"teammate":"@Rowan","message":"revoke-before-output"})).await;
        started.notified().await;
        ws.write().bot_mut("rowan").unwrap().extra.put("teamwork", false);
        release.notify_waiters();
        wait(&revoked).await;
        let again = json!({"action":"continue","thread_id":first["thread_id"],"message":"no access"});
        assert!(hub.delegate(&ws, &turn, "denied", again).await.is_err());
        let inspect = json!({"action":"inspect","job_id":first["job_id"]});
        let result = hub.delegate(&ws, &turn, "denied-inspect", inspect).await;
        assert!(result.is_err() || !result.unwrap().contains("Rowan kept orchid"));
    })
    .await
    .expect("delegates must return while work is in progress");
    {
        let requests = requests.lock();
        assert_eq!(requests.len(), 8);
        for request in requests.iter() {
            assert!(!request["input"].to_string().contains("Leader private"));
            assert!(!request["tools"].to_string().contains("delegate_teammate"));
        }
        assert!(!requests[1]["input"].to_string().contains("orchid-part"));
        let again = requests[2]["input"].to_string();
        assert!(again.contains("orchid-part") && again.contains("Rowan kept orchid") && !again.contains("fern-part"), "{again}");
        let corrected = requests[4]["input"].to_string();
        assert!(corrected.contains("shared-edit"), "{corrected}");
        let recalled = requests[5]["input"].to_string();
        assert!(recalled.contains("shared-anchor") && recalled.contains("Rowan updated spruce") && recalled.contains("shared-edit"), "{recalled}");
        assert!(!recalled.contains("orchid-part") && !recalled.contains("fern-part"));
        let state = ws.read();
        assert!(!state.run("r").unwrap().extra.at("teamwork").to_string().contains("Must never be delivered"));
        assert!(!state.chat("c").unwrap().extra.at("childWork").to_string().contains("Must never be delivered"));
    }
    host.shutdown().await;
    server.abort();
    ws.store().settle().await;
}
