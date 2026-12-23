//! Whole requests through a real workspace: an agent asks over HTTP, the Inbox puts the request in a
//! chat and admits a turn, the turn ends, and the agent reads the bot's answer. The engine is a script
//! that notes what it was asked and ends the turn when the test says so.

use std::{
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use bk_base::{Json, Map, Result, Value, json, now_ms, uuid};
use bk_core::{Answer, Args, Begin, Call, Caller, Engine, Event, Headless, Opening, Registry, Sent, Tool, ToolSource, Turn, Use, Workspace};
use bk_inbox::{
    a2a_peer::PeerProfile,
    contract::Origin,
    delivery::Admission,
    install::{Hub, Options},
    principals::Actor,
    todos::{TaskMaker, TodoTools},
    tools::InboxTools,
};
use bk_state::{Bot, Chat, Message, Run, State};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Script {
    sent: Mutex<Vec<Value>>,
}

impl Admission for Script {
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map, inbox: Value) -> Result<Sent> {
        let run = uuid();
        {
            let mut state = ws.write();
            let mut turn = Run { id: run.clone(), chat_id: chat.to_owned(), status: "Working".into(), time: now_ms(), ..Run::default() };
            turn.extra.insert("inbox".into(), inbox.clone());
            state.add_run(turn);
            if let Some(found) = state.chat_mut(chat) {
                found.messages.push(Message { role: "user".into(), text: Some(text.to_owned()), run_id: Some(run.clone()), ..Message::default() });
            }
        }
        self.sent.lock().push(json!({"chat": chat, "text": text, "options": Value::Object(options), "inbox": inbox, "run": run}));
        Ok(Sent { run: Some(run), ..Sent::default() })
    }
}

impl Engine for Script {
    fn tell(&self, _ws: &Arc<Workspace>, chat: &str, prompt: &str, options: Map) -> Result<Sent> {
        self.sent.lock().push(json!({"chat": chat, "told": prompt, "options": Value::Object(options)}));
        Ok(Sent::default())
    }
}

struct NoTasks;

impl TaskMaker for NoTasks {
    fn make(&self, _state: &mut State, _title: &str, _bot: &str) -> Result<String> {
        Ok("task-1".into())
    }
}

struct Scene {
    ws: Arc<Workspace>,
    hub: Arc<Hub>,
    script: Arc<Script>,
    port: u16,
    http: reqwest::Client,
    _dir: tempfile::TempDir,
}

impl Scene {
    async fn new() -> Self {
        let mut scene = Self::quiet(tempfile::tempdir().expect("a folder"));
        scene.listen(None).await;
        scene
    }

    /// The host starts on a folder, which may have been used before.
    async fn open(dir: tempfile::TempDir) -> Self {
        let mut scene = Self::quiet(dir);
        scene.listen(None).await;
        scene
    }

    /// The host without its listener, for a test that has to enroll an agent first.
    fn quiet(dir: tempfile::TempDir) -> Self {
        let ws = Workspace::open(Opening {
            dir: dir.path().to_path_buf(),
            version: "1".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        if ws.read().bot("pip").is_none() {
            ws.write().bots_mut().push(Bot { id: "pip".into(), name: "Pip".into(), ..Bot::default() });
        }
        let script = Arc::new(Script::default());
        ws.put_engine(script.clone());
        let mut registry = Registry::default();
        let hub = Hub::install(
            &ws,
            &mut registry,
            Options { admission: script.clone(), tasks: Arc::new(NoTasks), purchases: None, runtime: tokio::runtime::Handle::current() },
        );
        ws.set_registry(registry);
        Self { ws, hub, script, port: 0, http: reqwest::Client::builder().no_proxy().build().expect("a client"), _dir: dir }
    }

    async fn listen(&mut self, peers: Option<Vec<PeerProfile>>) {
        self.port = self.hub.listen_with(&self.ws, 0, peers).await.expect("a listener");
    }

    /// An agent that may use the bot, with its token.
    fn enroll(&self, name: &str) -> (String, String) {
        let principals = self.hub.delivery.principals().expect("principals");
        let pip = json!({"mode": "selected", "ids": ["pip"]});
        let grants = json!({"bots": {"view": pip, "send": pip, "receive": pip}, "resources": {"attachments": {"mode": "all", "actions": ["read", "write"]}}});
        let (_, code) = principals.create_invitation(&json!({"overrides": grants}), &Actor::owner()).expect("an invitation");
        let issued = principals.enroll(&json!(code), &json!({"name": name})).expect("a call").expect("enrolled");
        (issued.principal_id, issued.token)
    }

    async fn api(&self, token: &str, path: &str, body: Value) -> Value {
        let response = self.http.post(format!("http://127.0.0.1:{}{path}", self.port)).bearer_auth(token).json(&body).send().await.expect("an answer");
        response.json().await.expect("JSON")
    }

    /// One of the owner's calls, as the window makes it.
    async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        self.ws.call(Call { ws: self.ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
    }

    async fn until<T>(&self, what: &str, mut look: impl FnMut() -> Option<T>) -> T {
        for _ in 0..200 {
            if let Some(found) = look() {
                return found;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        panic!("nothing happened: {what}");
    }

    /// The bot's turn ends with this reply.
    fn finish(&self, run: &str, reply: &str) {
        let chat = {
            let mut state = self.ws.write();
            let chat = state.run(run).map(|run| run.chat_id.clone()).expect("a run");
            if let Some(turn) = state.run_mut(run) {
                turn.status = "Completed".into();
            }
            if let Some(found) = state.chat_mut(&chat) {
                found.messages.push(Message { role: "assistant".into(), text: Some(reply.to_owned()), run_id: Some(run.to_owned()), ..Message::default() });
            }
            chat
        };
        self.ws.tell(Event::Turn { chat, run: run.to_owned() });
    }
}

fn ask(key: &str, text: &str) -> Value {
    json!({"botId": "pip", "version": 1, "type": "request", "idempotencyKey": key, "text": text})
}

#[tokio::test(flavor = "multi_thread")]
async fn an_agent_asks_a_bot_and_reads_its_answer() {
    let scene = Scene::new().await;
    let (_, token) = scene.enroll("Agent A");
    let made = scene.api(&token, "/v1/inbox/mutate", ask("first", "@Pip Check the totals")).await;
    let request = made.text("requestId").expect("a request").to_owned();
    let sent = scene.until("the request becomes a turn", || scene.script.sent.lock().first().cloned()).await;
    assert_eq!(sent.text("text"), Some("@Pip Check the totals"));
    assert_eq!(sent.at("options").at("from").text("name"), Some("Agent A"));
    assert_eq!(sent.at("options").at("from").text("kind"), Some("agent"));
    assert_eq!(sent.at("options").at("notify"), &json!(false));
    assert_eq!(sent.at("options").at("keepTitle"), &json!(true));
    assert_eq!(sent.at("inbox").text("requestId"), Some(request.as_str()));
    let chat = sent.text("chat").expect("a chat").to_owned();
    {
        let state = scene.ws.read();
        let found = state.chat(&chat).expect("the chat");
        assert_eq!(found.title.as_deref(), Some("Inbox: Agent A"));
        assert_eq!(found.bot_id, "pip");
        assert_eq!(found.extra.text("inboxConversation"), sent.at("inbox").text("conversationId"));
    }
    // The request is still open while the bot works.
    let status = scene.api(&token, "/v1/inbox/get", json!({"botId": "pip", "requestId": request})).await;
    assert_ne!(status.text("state"), Some("completed"));

    scene.finish(sent.text("run").expect("a run"), "Totals checked");
    scene
        .until("the answer reaches the agent", || {
            let again = scene.hub.delivery.service().ok()?.host.pending().ok()?;
            again.is_empty().then_some(())
        })
        .await;
    let status = scene.api(&token, "/v1/inbox/get", json!({"botId": "pip", "requestId": request})).await;
    assert_eq!(status.text("state"), Some("completed"), "{status}");
    let read = scene.api(&token, "/v1/inbox/read", json!({"botId": "pip", "threadId": made.text("threadId")})).await;
    assert!(read.to_string().contains("@Agent A Totals checked"), "{read}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_silent_answer_completes_without_words() {
    let scene = Scene::new().await;
    let (_, token) = scene.enroll("Agent B");
    let made = scene.api(&token, "/v1/inbox/mutate", ask("quiet", "@Pip Anything new?")).await;
    let request = made.text("requestId").expect("a request").to_owned();
    let sent = scene.until("a turn", || scene.script.sent.lock().first().cloned()).await;
    scene.finish(sent.text("run").expect("a run"), "[SILENT]");
    scene.until("the request ends", || scene.hub.delivery.service().ok()?.host.pending().ok()?.is_empty().then_some(())).await;
    let status = scene.api(&token, "/v1/inbox/get", json!({"botId": "pip", "requestId": request})).await;
    assert_eq!(status.text("state"), Some("completed"), "{status}");
    assert!(!status.to_string().contains("[SILENT]"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_revoked_agent_gets_no_turn() {
    let scene = Scene::new().await;
    let (principal, token) = scene.enroll("Agent C");
    scene.hub.delivery.principals().expect("principals").revoke_principal(&principal, &Actor::owner()).expect("a revocation");
    let refused = scene.api(&token, "/v1/inbox/mutate", ask("late", "@Pip Hello")).await;
    assert!(refused.text("requestId").is_none(), "{refused}");
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(scene.script.sent.lock().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_board_asks_an_agent_and_collects_the_answer() {
    let scene = Scene::new().await;
    let (principal, token) = scene.enroll("Agent D");
    let work = scene.hub.external_work();
    let chat = {
        let mut state = scene.ws.write();
        work.ensure_chat(&mut state, None, "pip", "Task · Totals", None)
    };
    let sent = work.send(&scene.ws.read(), &principal, "pip", &chat, "ext-task:t1:abc", "@Agent D Please total this", "task:t1:abc", &[]).expect("a request");
    let request = sent.text("requestId").expect("a request id").to_owned();
    let dispatch = json!({"principalId": principal, "botId": "pip", "requestId": request, "conversationId": sent.at("conversationId"), "threadId": sent.at("threadId"), "chatId": chat, "turnId": "ext-task:t1:abc"});
    // The agent finds the request, takes it and completes it.
    let available = scene.api(&token, "/v1/inbox/available", json!({"botId": "pip"})).await;
    assert!(available.to_string().contains(&request), "{available}");
    let claimed =
        scene.api(&token, "/v1/inbox/mutate", json!({"botId": "pip", "version": 1, "type": "claim", "requestId": request, "idempotencyKey": "c1"})).await;
    let lease = claimed.text("leaseId").expect("a lease").to_owned();
    scene
        .api(
            &token,
            "/v1/inbox/mutate",
            json!({"botId": "pip", "version": 1, "type": "acknowledge", "requestId": request, "leaseId": lease, "idempotencyKey": "a1"}),
        )
        .await;
    let done = scene
        .api(
            &token,
            "/v1/inbox/mutate",
            json!({"botId": "pip", "version": 1, "type": "complete", "requestId": request, "leaseId": lease, "text": "@Pip Total: 42", "idempotencyKey": "d1"}),
        )
        .await;
    assert!(done.get("error").is_none() && done.text("code").is_none(), "{done}");
    let collected = work.collect(&scene.ws.read(), &dispatch);
    assert!(collected.at("revoked").is_null(), "{collected}");
    assert_eq!(collected.list("pending").len(), 1, "{collected}");
    assert!(collected.to_string().contains("Total: 42"));
    assert!(scene.script.sent.lock().is_empty(), "board work never becomes a chat turn");
    work.ack_pending(&scene.ws.read(), collected.list("pending"));
    assert!(work.collect(&scene.ws.read(), &dispatch).list("pending").is_empty());
    // The board stops asking: cancelling a settled request is refused quietly.
    assert!(!work.cancel(&dispatch));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_restart_goes_on_with_what_waited() {
    let scene = Scene::new().await;
    let (_, token) = scene.enroll("Agent E");
    let made = scene.api(&token, "/v1/inbox/mutate", ask("before", "@Pip Remember this")).await;
    let request = made.text("requestId").expect("a request").to_owned();
    let sent = scene.until("a turn", || scene.script.sent.lock().first().cloned()).await;
    assert_eq!(sent.at("inbox").text("requestId"), Some(request.as_str()));
    // The host stops while the turn works, and starts again on the same folder.
    scene.hub.delivery.close();
    if let Some(listener) = scene.hub.listener() {
        listener.close().await;
    }
    let Scene { ws, _dir, .. } = scene;
    ws.store().stop().await.expect("saved");
    drop(ws);
    let again = Scene::open(_dir).await;
    assert!(again.hub.delivery.enabled());
    // The request is still open, and the run that works on it is still in the chat.
    let seen = again.api(&token, "/v1/inbox/get", json!({"botId": "pip", "requestId": request})).await;
    assert_ne!(seen.text("state"), Some("completed"), "{seen}");
    again.hub.delivery.schedule();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(again.script.sent.lock().is_empty(), "the request is not admitted twice");
    let resumed = {
        let state = again.ws.read();
        let run = state.run(sent.text("run").expect("a run")).expect("the run is kept");
        let chat = state.chat(&run.chat_id).expect("the chat is kept");
        bk_core::Inbox::resume_message(&*again.hub.delivery, &state, run, chat)
    };
    assert_eq!(resumed.and_then(|message| message.text).as_deref(), Some("@Pip Remember this"));
    // The turn that goes on ends, and the agent is answered.
    again.finish(sent.text("run").expect("a run"), "Remembered");
    again.until("the answer", || again.hub.delivery.service().ok()?.host.pending().ok()?.is_empty().then_some(())).await;
    let done = again.api(&token, "/v1/inbox/get", json!({"botId": "pip", "requestId": request})).await;
    assert_eq!(done.text("state"), Some("completed"), "{done}");
}

/// `desktop/test/external-agents-ui.test.mjs`: the owner's calls manage invitations, enrollment, roles, credentials,
/// setup and revoke, and no secret is shown twice.
#[tokio::test(flavor = "multi_thread")]
async fn the_owner_manages_agents_without_a_secret_leaking() {
    let scene = Scene::new().await;
    let overview = scene.call("externalAgentsOverview", vec![]).await.expect("an overview");
    assert_eq!(overview.at("listener").at("active"), &Value::Bool(true));
    assert_eq!(overview.at("listener").at("port").as_u64(), Some(u64::from(scene.port)));
    let roles: Vec<&str> = overview.list("roles").iter().filter_map(|role| role.text("id")).collect();
    assert_eq!(roles, ["xt_none", "xt_messenger", "xt_collaborator"]);
    let created = scene
        .call(
            "externalAgentCreateInvitation",
            vec![json!({
                "roleId": "xt_messenger", "note": "Juniper",
                "overrides": {"bots": {"view": {"mode": "selected", "ids": ["pip"]}, "send": {"mode": "selected", "ids": ["pip"]}, "receive": {"mode": "selected", "ids": ["pip"]}, "delegate": {"mode": "none", "ids": []}}},
                "setup": {"client": "cli", "pickup": "scheduled", "intervalMinutes": 10},
            })],
        )
        .await
        .expect("an invitation");
    let code = created.text("code").expect("a code").to_owned();
    assert!(code.starts_with("bkinv1_"));
    assert_eq!(created.at("invitation").text("note"), Some("Juniper"));
    assert_eq!(created.at("setup").text("pickup"), Some("scheduled"));
    let after = scene.call("externalAgentsOverview", vec![]).await.expect("an overview");
    assert!(!after.to_string().contains(&code), "the code is shown once");
    assert_eq!(after.list("invitations").len(), 1);
    assert_eq!(after.list("invitations")[0].text("state"), Some("open"));
    let principals = scene.hub.delivery.principals().expect("principals");
    let enrolled = principals.enroll(&json!(code), &json!({"name": "Juniper", "source": "CLI"})).expect("a call").expect("enrolled");
    let pid = enrolled.principal_id.clone();
    let detail = scene.call("externalAgentDetail", vec![json!(pid)]).await.expect("a detail");
    assert_eq!(detail.at("principal").at("profile").text("name"), Some("Juniper"));
    assert_eq!(detail.at("principal").at("botCount").as_u64(), Some(1));
    assert_eq!(detail.at("principal").at("delivery").text("client"), Some("cli"));
    assert_eq!(detail.at("principal").at("delivery").text("pickup"), Some("scheduled"));
    assert_eq!(detail.at("principal").at("delivery").at("intervalMinutes").as_u64(), Some(10));
    assert!(!detail.to_string().contains(&enrolled.token));
    let live =
        scene.call("externalAgentSetSetup", vec![json!(pid), json!({"client": "cli", "pickup": "live"})]).await.expect_err("a command line cannot be live");
    assert!(live.to_string().contains("pickup"), "{live}");
    let set = scene.call("externalAgentSetSetup", vec![json!(pid), json!({"client": "mcp", "pickup": "manual"})]).await.expect("a setup");
    assert_eq!(set.at("principal").at("delivery").text("client"), Some("mcp"));
    assert_eq!(set.at("principal").at("delivery").text("pickup"), Some("manual"));
    // A role of the person's own: in use, it stays; unused, it goes; a built-in one never goes.
    let saved = scene
        .call(
            "externalAgentSaveRole",
            vec![json!({"name": "Copy reviewer", "policy": {"bots": {"view": {"mode": "selected", "ids": ["pip"]}, "send": {"mode": "none", "ids": []}, "receive": {"mode": "selected", "ids": ["pip"]}, "delegate": {"mode": "none", "ids": []}}}})],
        )
        .await
        .expect("a role");
    let role = saved.at("role").text("id").expect("a role id").to_owned();
    let moved = scene.call("externalAgentSetRole", vec![json!(pid), json!(role)]).await.expect("a role set");
    assert_eq!(moved.at("principal").text("roleId"), Some(role.as_str()));
    assert!(scene.call("externalAgentDeleteRole", vec![json!(role)]).await.is_err());
    scene.call("externalAgentSetRole", vec![json!(pid), json!("xt_messenger")]).await.expect("back");
    let gone = scene.call("externalAgentDeleteRole", vec![json!(role)]).await.expect("deleted");
    assert!(!gone.list("roles").iter().any(|held| held.text("id") == Some(role.as_str())));
    assert!(scene.call("externalAgentDeleteRole", vec![json!("xt_messenger")]).await.is_err());
    // Tokens are given once.
    let issued = scene.call("externalAgentIssueCredential", vec![json!(pid)]).await.expect("a credential");
    assert!(issued.text("token").is_some_and(|token| token.starts_with("bkx1.")));
    let rotated = scene.call("externalAgentRotateCredential", vec![issued.at("credentialId").clone()]).await.expect("a rotation");
    assert_ne!(rotated.at("credentialId"), issued.at("credentialId"));
    let after_revoke = scene.call("externalAgentRevokeCredential", vec![rotated.at("credentialId").clone()]).await.expect("a revocation");
    let shown = after_revoke.to_string();
    assert!(!shown.contains(issued.text("token").unwrap_or("-")) && !shown.contains(rotated.text("token").unwrap_or("-")));
    let revoked = scene.call("externalAgentRevoke", vec![json!(pid)]).await.expect("a revocation");
    let agent = revoked.list("principals").iter().find(|held| held.text("id") == Some(pid.as_str())).expect("the agent stays listed");
    assert_eq!(agent.text("status"), Some("revoked"));
    assert_eq!(agent.at("botCount").as_u64(), Some(0));
    assert_eq!(agent.at("activeCredentials").as_u64(), Some(0));
    let audit = scene.call("externalAgentAudit", vec![json!({"principalId": pid})]).await.expect("an audit");
    assert!(audit.as_array().is_some_and(|list| list.len() >= 4));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(scene.ws.dir().join("external-agents-ui.json")).expect("the preferences").permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }
}

// ── a bot asks an A2A peer (desktop/test/a2a.test.mjs, the peer side) ────────────────────────────

/// What a scripted peer does with one JSON-RPC call.
enum Reply {
    /// Answers with this result.
    Result(Value),
    /// Closes the connection without a word.
    Hangup,
}

/// An A2A peer on a local port: it serves its card, notes each method asked and answers as the test says.
struct Peer {
    endpoint: String,
    methods: Arc<Mutex<Vec<String>>>,
}

impl Peer {
    async fn start(answer: impl Fn(&Value) -> Reply + Send + Sync + 'static) -> Self {
        use tokio::{
            io::{AsyncReadExt, AsyncWriteExt},
            net::TcpListener,
        };
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("a port");
        let endpoint = format!("http://127.0.0.1:{}/agent", listener.local_addr().expect("an address").port());
        let methods = Arc::new(Mutex::new(Vec::new()));
        let (seen, answer, card_url) = (methods.clone(), Arc::new(answer), endpoint.clone());
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else { return };
                let (seen, answer, card_url) = (seen.clone(), answer.clone(), card_url.clone());
                tokio::spawn(async move {
                    let mut data = Vec::new();
                    let mut chunk = [0u8; 8192];
                    let (head, body) = loop {
                        let Ok(read) = socket.read(&mut chunk).await else { return };
                        if read == 0 {
                            return;
                        }
                        data.extend_from_slice(&chunk[..read]);
                        let Some(split) = data.windows(4).position(|window| window == b"\r\n\r\n") else { continue };
                        let head = String::from_utf8_lossy(&data[..split]).to_string();
                        let length = head
                            .lines()
                            .find_map(|line| line.to_ascii_lowercase().strip_prefix("content-length:").and_then(|value| value.trim().parse::<usize>().ok()))
                            .unwrap_or(0);
                        if data.len() >= split + 4 + length {
                            break (head, data[split + 4..split + 4 + length].to_vec());
                        }
                    };
                    let reply = if head.starts_with("GET /.well-known/agent-card.json") {
                        json!({"name": "Gus", "version": "1", "protocolVersion": "0.3.0", "preferredTransport": "JSONRPC", "url": card_url,
                            "defaultInputModes": ["text/plain"], "defaultOutputModes": ["text/plain"], "capabilities": {"streaming": false}, "skills": [{"id": "test"}]})
                            .to_string()
                    } else {
                        let call: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                        seen.lock().push(call.text("method").unwrap_or_default().to_owned());
                        match answer(&call) {
                            Reply::Hangup => return,
                            Reply::Result(result) => json!({"jsonrpc": "2.0", "id": call.at("id"), "result": result}).to_string(),
                        }
                    };
                    let response =
                        format!("HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{reply}", reply.len());
                    let _ = socket.write_all(response.as_bytes()).await;
                });
            }
        });
        Self { endpoint, methods }
    }
}

fn task(id: &str, context: &str, state: &str) -> Value {
    json!({"kind": "task", "id": id, "contextId": context, "status": {"state": state}})
}

impl Scene {
    /// A host whose agent "Gus" is connected to the peer, with the bot's request made to it.
    async fn with_peer(peer: &Peer) -> (Self, String) {
        let mut scene = Self::quiet(tempfile::tempdir().expect("a folder"));
        let (principal, token) = scene.enroll("Gus");
        let profile = PeerProfile { bot_id: "pip".into(), token, endpoint: peer.endpoint.clone(), bearer: None, skill: None, idempotent_send: false };
        scene.listen(Some(vec![profile])).await;
        (scene, principal)
    }

    /// The bot asks the peer, as a chat turn does with `inbox_send`. Gives the request's id.
    fn ask(&self, principal: &str, text: &str) -> String {
        let chat = {
            let mut state = self.ws.write();
            self.hub.external_work().ensure_chat(&mut state, None, "pip", "Asking Gus", None)
        };
        let origin = Origin { chat_id: chat, turn_id: uuid(), unattended: false };
        let input = json!({"type": "request", "version": 1, "text": format!("@Gus {text}"), "idempotencyKey": uuid()});
        let sent = self.hub.delivery.service().expect("a service").host.send(principal, "pip", Some(&origin), &input).expect("a request");
        sent.text("requestId").expect("a request id").to_owned()
    }

    fn state_of(&self, principal: &str, request: &str) -> String {
        let seen = self.hub.delivery.service().expect("a service").host.wait(principal, "pip", request).expect("a state");
        seen.text("state").unwrap_or_default().to_owned()
    }

    async fn becomes(&self, principal: &str, request: &str, state: &str) {
        self.until(state, || (self.state_of(principal, request) == state).then_some(())).await;
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_peers_rejection_and_failure_are_kept_as_they_are() {
    let peer = Peer::start(|call| {
        let ends = call.at("params").at("message").list("parts").first().and_then(|part| part.text("text")).is_some_and(|text| text.ends_with("no"));
        Reply::Result(task(&uuid(), &uuid(), if ends { "rejected" } else { "failed" }))
    })
    .await;
    let (scene, principal) = Scene::with_peer(&peer).await;
    let (no, bad) = (scene.ask(&principal, "no"), scene.ask(&principal, "failed"));
    scene.becomes(&principal, &no, "declined").await;
    scene.becomes(&principal, &bad, "failed").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn polling_backs_off_and_asks_again_until_the_peer_is_done() {
    let calls = Arc::new(AtomicUsize::new(0));
    let count = calls.clone();
    let peer = Peer::start(move |_| {
        let reply = json!({"kind": "message", "role": "agent", "messageId": "m", "taskId": "job", "contextId": "remote", "parts": [{"kind": "text", "text": "partial"}], "metadata": {"botkins.type": "reply"}});
        let state = if count.fetch_add(1, Ordering::SeqCst) == 0 { "working" } else { "completed" };
        Reply::Result(json!({"kind": "task", "id": "job", "contextId": "remote", "history": [reply], "status": {"state": state}}))
    })
    .await;
    let (scene, principal) = Scene::with_peer(&peer).await;
    let request = scene.ask(&principal, "start");
    scene.until("the first call", || (calls.load(Ordering::SeqCst) == 1).then_some(())).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(*peer.methods.lock(), ["message/send"], "no second call at once");
    scene.becomes(&principal, &request, "completed").await;
    assert_eq!(*peer.methods.lock(), ["message/send", "tasks/get"]);
}

#[tokio::test(flavor = "multi_thread")]
async fn one_remote_task_never_answers_two_threads() {
    let peer = Peer::start(|_| Reply::Result(task("shared", "same", "completed"))).await;
    let (scene, principal) = Scene::with_peer(&peer).await;
    let first = scene.ask(&principal, "one");
    scene.becomes(&principal, &first, "completed").await;
    let second = scene.ask(&principal, "two");
    scene.becomes(&principal, &second, "failed").await;
}

#[tokio::test(flavor = "multi_thread")]
async fn an_ambiguous_send_to_a_peer_without_a_replay_guarantee_is_never_repeated() {
    let peer = Peer::start(|_| Reply::Hangup).await;
    let (scene, principal) = Scene::with_peer(&peer).await;
    let request = scene.ask(&principal, "once");
    scene.becomes(&principal, &request, "failed").await;
    assert_eq!(peer.methods.lock().len(), 1);
}

// ── the tools of a turn ──────────────────────────────────────────────────────────────────────────

impl Scene {
    /// A chat of the bot's and a live turn in it, as the engine begins one.
    fn live_turn(&self) -> (String, Arc<Turn>) {
        let chat = Chat { id: uuid(), bot_id: "pip".into(), title: Some("Chat".into()), time: now_ms(), created_at: Some(now_ms()), ..Chat::default() };
        let chat_id = chat.id.clone();
        let run = Run { id: uuid(), chat_id: chat_id.clone(), bot_id: Some("pip".into()), status: "running".into(), time: now_ms(), ..Run::default() };
        let turn = Turn::new(&self.ws, Begin { chat_id: chat_id.clone(), run_id: run.id.clone(), bot_id: "pip".into(), ..Begin::default() });
        let mut state = self.ws.write();
        state.add_chat(chat);
        state.add_run(run);
        assert!(self.ws.active.begin(&mut state, &turn));
        (chat_id, turn)
    }

    async fn use_tool(&self, tools: &[Tool], turn: &Arc<Turn>, name: &str, args: Value) -> Result<String> {
        let Some(tool) = tools.iter().find(|tool| tool.name == name) else {
            panic!("no tool {name} in {:?}", tools.iter().map(|tool| tool.name.as_str()).collect::<Vec<_>>())
        };
        let used = Use { ws: self.ws.clone(), turn: turn.clone(), call_id: "c".into(), args, cancel: CancellationToken::new() };
        match tool.run(used).await? {
            Answer::Text(text) => Ok(text),
            Answer::Json(value) | Answer::Whole(value) => Ok(value.to_string()),
        }
    }

    fn names(tools: &[Tool]) -> Vec<&str> {
        tools.iter().map(|tool| tool.name.as_str()).collect()
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_asks_an_agent_and_checks_on_it_through_its_tools() {
    let scene = Scene::new().await;
    let (principal, _) = scene.enroll("Gus");
    let source = InboxTools(scene.hub.delivery.clone());
    let (_, turn) = scene.live_turn();
    let tools = source.tools(&scene.ws, &turn);
    assert_eq!(Scene::names(&tools), ["inbox_send", "inbox_status", "inbox_cancel"]);
    let refused = scene.use_tool(&tools, &turn, "inbox_send", json!({"text": "@Nobody hi", "idempotencyKey": "k0"})).await.expect_err("no such agent");
    assert_eq!(refused.to_string(), "Start with one available agent's @name.");
    let sent = scene.use_tool(&tools, &turn, "inbox_send", json!({"text": "@Gus hello", "idempotencyKey": "k1"})).await.expect("a receipt");
    let receipt: Value = serde_json::from_str(&sent).expect("JSON");
    let request = receipt.text("requestId").expect("a request id").to_owned();
    let status = scene.use_tool(&tools, &turn, "inbox_status", json!({"agent": "@Gus", "requestId": request})).await.expect("a status");
    let status: Value = serde_json::from_str(&status).expect("JSON");
    assert!(status.get("origin").is_none(), "where the ask came from stays inside: {status}");
    assert_ne!(status.text("state"), Some("completed"));
    scene.use_tool(&tools, &turn, "inbox_cancel", json!({"agent": "@Gus", "requestId": request, "idempotencyKey": "k2"})).await.expect("a cancellation");
    assert_eq!(scene.state_of(&principal, &request), "cancelled");
    // In a group the turn has the chat as the bot that speaks has it: one that is not the group's first bot is offered them too.
    let alone = scene.ws.read().chat(&turn.chat_id).cloned().expect("the chat");
    {
        let mut state = scene.ws.write();
        let mut other = state.bot("pip").cloned().expect("the bot");
        other.id = "first".into();
        state.bots_mut().push(other);
        let chat = state.chat_mut(&turn.chat_id).expect("the chat");
        chat.bot_id = "first".into();
        chat.bot_ids = Some(vec!["first".into(), "pip".into()]);
    }
    turn.set_view(Some(alone.clone()));
    let names = source.tools(&scene.ws, &turn).iter().map(|tool| tool.name.clone()).collect::<Vec<_>>();
    assert!(["inbox_status", "inbox_cancel"].iter().all(|name| names.iter().any(|offered| offered == name)), "{names:?}");
    turn.set_view(None);
    assert!(source.tools(&scene.ws, &turn).is_empty(), "the group's chat isn't this bot's own");
    *scene.ws.write().chat_mut(&turn.chat_id).expect("the chat") = alone;
    // A turn that is over answers nothing, and an agent that was revoked is not offered.
    scene.ws.active.end(&mut scene.ws.write(), &turn);
    turn.state().ended = true;
    let gone = scene.use_tool(&tools, &turn, "inbox_status", json!({"agent": "@Gus", "requestId": request})).await.expect_err("a finished turn");
    assert_eq!(gone.to_string(), "This Inbox turn is no longer available.");
    scene.hub.delivery.principals().expect("principals").revoke_principal(&principal, &Actor::owner()).expect("a revocation");
    let (_, next) = scene.live_turn();
    assert!(!Scene::names(&source.tools(&scene.ws, &next)).contains(&"inbox_send"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bot_reads_only_the_to_dos_shared_with_it() {
    let scene = Scene::new().await;
    let source = TodoTools(scene.hub.todos.clone());
    let id = "11111111-1111-4111-8111-111111111111";
    let mut item = json!({"op": "save", "id": id, "revision": 0, "title": "Read only", "sharedWith": ["pip"], "remindAt": null});
    scene.hub.todos.call(&scene.ws, &item, "owner").expect("saved");
    let other = "22222222-2222-4222-8222-222222222222";
    scene
        .hub
        .todos
        .call(&scene.ws, &json!({"op": "save", "id": other, "revision": 0, "title": "Private", "sharedWith": [], "remindAt": null}), "owner")
        .expect("saved");
    let (_, turn) = scene.live_turn();
    let tools = source.tools(&scene.ws, &turn);
    assert_eq!(Scene::names(&tools), ["shared_todos"]);
    assert_eq!(tools[0].family, Some("board"));
    let read: Value = serde_json::from_str(&scene.use_tool(&tools, &turn, "shared_todos", json!({})).await.expect("a read")).expect("JSON");
    assert_eq!(read, json!({"access": "read-only", "items": [{"title": "Read only", "done": false}]}));
    // Each read looks again: once the item is not shared, it is not there.
    item["revision"] = json!(1);
    item["sharedWith"] = json!([]);
    scene.hub.todos.call(&scene.ws, &item, "owner").expect("saved");
    let read: Value = serde_json::from_str(&scene.use_tool(&tools, &turn, "shared_todos", json!({})).await.expect("a read")).expect("JSON");
    assert_eq!(read.at("items"), &json!([]));
    scene.ws.active.end(&mut scene.ws.write(), &turn);
    turn.state().ended = true;
    assert!(scene.use_tool(&tools, &turn, "shared_todos", json!({})).await.is_err());
}
