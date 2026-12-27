//! What the test files share: a workspace with the starter bots, workflows and this crate installed, an engine that answers from a script,
//! a relay that answers from lists, and a local server that plays GitHub. Nothing here reaches the real network.

#![allow(dead_code)]

use std::{path::PathBuf, sync::Arc, time::Duration};

use axum::{
    Router,
    body::Bytes,
    extract::State as AxumState,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::IntoResponse,
};
use bk_base::{Json, Map, Result, Value, json};
use bk_core::{Args, BoxFuture, Call, Caller, Engine, Headless, Opening, Registry, Sent, Workspace};
use bk_github::{
    feature::{GithubFeature, install_with},
    gh::{GhCall, GhExec, GhExit, GhResult},
    poll::Poller,
    relay::{Claim, GithubRelay, Token},
};
use bk_state::{Bot, Chat, Message, Run};
use bk_workflows::Workflows;
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

pub const STARTERS: [(&str, &str); 3] = [("pip", "Pip"), ("scout", "Scout"), ("patch", "Patch")];

/// A message the engine was asked to send.
#[derive(Clone, Debug)]
pub struct Sending {
    pub chat: String,
    pub text: String,
    pub options: Map,
}

/// An engine whose turns end at once, each with the next reply of the script ("ok" when it is spent).
#[derive(Default)]
pub struct Scripted {
    pub sent: Mutex<Vec<Sending>>,
    pub replies: Mutex<Vec<Result<String>>>,
}

impl Engine for Scripted {
    fn send(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.sent.lock().push(Sending { chat: chat.into(), text: text.into(), options: options.clone() });
        let reply = {
            let mut replies = self.replies.lock();
            if replies.is_empty() { Ok("ok".to_owned()) } else { replies.remove(0) }
        };
        let mut state = ws.write();
        let id = bk_base::uuid();
        let now = bk_base::now_ms();
        let mut run = Run { id: id.clone(), chat_id: chat.into(), time: now, finished: Some(now), ..Run::default() };
        run.workflow_run_id = options.get("workflowRunId").and_then(Value::as_str).map(str::to_owned);
        if let Some(node) = options.get("workflowNodeId") {
            run.extra.insert("workflowNodeId".into(), node.clone());
        }
        match reply {
            Ok(reply) => {
                run.status = "Completed".into();
                let mut message = Message::new("assistant", reply, now);
                message.run_id = Some(id);
                if let Some(chat) = state.chat_mut(chat) {
                    chat.messages.push(message);
                }
            }
            Err(error) => {
                run.status = "Needs you".into();
                run.ending = Some("failed".into());
                run.detail = Some(error.message().to_owned());
            }
        }
        state.add_run(run);
        Ok(Sent::default())
    }
}

/// `gh` that is not there.
pub struct NoGh;

impl GhExec for NoGh {
    fn run(&self, _call: GhCall) -> BoxFuture<GhResult> {
        Box::pin(async { GhResult { exit: Some(GhExit::Missing("no gh".into())), ..GhResult::default() } })
    }
    fn find_gh(&self) -> Option<PathBuf> {
        None
    }
    fn env(&self) -> Vec<(String, String)> {
        Vec::new()
    }
}

/// A relay that answers from lists and remembers what it was asked.
#[derive(Default)]
pub struct FakeRelay {
    pub connected: Mutex<bool>,
    /// The token for every repository (none: the app is not installed).
    pub token: Mutex<Option<String>>,
    /// The claims that are lost.
    pub lost: Mutex<Vec<String>>,
    pub claims: Mutex<Vec<String>>,
    pub token_asks: Mutex<Vec<(String, Option<Value>)>>,
    pub repos: Mutex<Vec<Vec<String>>>,
    pub fallback: Mutex<Vec<bool>>,
    pub installations: Mutex<Value>,
    pub unbound: Mutex<Vec<i64>>,
}

impl GithubRelay for FakeRelay {
    fn is_connected(&self) -> bool {
        *self.connected.lock()
    }
    fn installation_token(&self, repo: &str, permissions: Option<&Value>) -> BoxFuture<Result<Option<Token>>> {
        self.token_asks.lock().push((repo.to_owned(), permissions.cloned()));
        let token = self.token.lock().clone().and_then(|text| Token::new(&text));
        Box::pin(async move { Ok(token) })
    }
    fn claim_delivery(&self, delivery_id: &str) -> BoxFuture<Result<Claim>> {
        self.claims.lock().push(delivery_id.to_owned());
        let lost = self.lost.lock().iter().any(|id| id == delivery_id);
        Box::pin(async move { Ok(if lost { Claim::Lost } else { Claim::Won }) })
    }
    fn create_install_url(&self, app_slug: &str) -> BoxFuture<Result<Value>> {
        let url = format!("https://github.com/apps/{app_slug}/installations/new?state=signed");
        Box::pin(async move { Ok(json!({"ok": true, "url": url})) })
    }
    fn list_installations(&self) -> BoxFuture<Result<Value>> {
        let listed = self.installations.lock().clone();
        Box::pin(async move { Ok(listed) })
    }
    fn unbind_installation(&self, id: i64) -> BoxFuture<Result<Value>> {
        self.unbound.lock().push(id);
        Box::pin(async move { Ok(json!({"ok": true, "installations": []})) })
    }
    fn repos_changed(&self, repos: &[String]) {
        self.repos.lock().push(repos.to_vec());
    }
    fn user_token_fallback_changed(&self, allow: bool) {
        self.fallback.lock().push(allow);
    }
}

/// What the local GitHub was asked.
#[derive(Clone, Debug)]
pub struct Request {
    pub method: String,
    pub path: String,
    pub authorization: String,
    pub body: Value,
}

/// A local server that plays GitHub: it answers what the crate asks of it and records it.
#[derive(Default)]
pub struct Github {
    pub requests: Mutex<Vec<Request>>,
    /// The permission of every collaborator (`write`); a login in `forbidden` gets a 404.
    pub permission: Mutex<String>,
    pub forbidden: Mutex<Vec<String>>,
    /// The status of posting a comment (201 by default).
    pub comment_status: Mutex<Option<u16>>,
}

pub struct Server {
    pub github: Arc<Github>,
    pub base: String,
}

async fn play(AxumState(github): AxumState<Arc<Github>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> impl IntoResponse {
    let path = uri.path().to_owned();
    let body_json: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
    github.requests.lock().push(Request {
        method: method.to_string(),
        path: path.clone(),
        authorization: headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned(),
        body: body_json,
    });
    let json_answer =
        |status: u16, value: Value| (StatusCode::from_u16(status).unwrap_or(StatusCode::OK), [("content-type", "application/json")], value.to_string());
    if method == Method::GET && path.contains("/collaborators/") && path.ends_with("/permission") {
        let login = path.rsplit('/').nth(1).unwrap_or_default().to_owned();
        if github.forbidden.lock().contains(&login) {
            return json_answer(404, json!({"message": "Not Found"}));
        }
        let permission = github.permission.lock().clone();
        return json_answer(200, json!({"permission": if permission.is_empty() { "write".to_owned() } else { permission }}));
    }
    if method == Method::POST && path.ends_with("/reactions") {
        return json_answer(201, json!({"id": 1, "content": "eyes"}));
    }
    if method == Method::POST && path.ends_with("/comments") {
        let status = github.comment_status.lock().unwrap_or(201);
        return json_answer(
            status,
            json!({"id": 99, "html_url": format!("https://github.com{}#issuecomment-99", path.trim_start_matches("/repos").trim_end_matches("/comments"))}),
        );
    }
    json_answer(404, json!({"message": "Not Found"}))
}

impl Server {
    pub async fn start() -> Self {
        let github = Arc::new(Github::default());
        let app = Router::new().fallback(play).with_state(github.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.expect("a local port");
        let base = format!("http://{}", listener.local_addr().expect("an address"));
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        Self { github, base }
    }

    pub fn requests(&self) -> Vec<Request> {
        self.github.requests.lock().clone()
    }

    /// The requests that were comments.
    pub fn comments(&self) -> Vec<Request> {
        self.requests().into_iter().filter(|request| request.method == "POST" && request.path.ends_with("/comments")).collect()
    }
}

pub struct World {
    pub ws: Arc<Workspace>,
    pub workflows: Arc<Workflows>,
    pub github: Arc<GithubFeature>,
    pub engine: Arc<Scripted>,
    pub relay: Arc<FakeRelay>,
    pub server: Server,
    pub dir: PathBuf,
    _temp: Option<tempfile::TempDir>,
}

impl World {
    pub async fn new() -> Self {
        let temp = tempfile::tempdir().expect("a temporary folder");
        let dir = temp.path().join("data");
        let mut world = Self::open(dir, true).await;
        world._temp = Some(temp);
        world
    }

    /// Opens (or opens again) the workspace in a folder. The starter bots are added to a new one only.
    pub async fn open(dir: PathBuf, fresh: bool) -> Self {
        Self::open_polling(dir, fresh, None).await
    }

    /// The same with a poller in place before the features start.
    async fn open_polling(dir: PathBuf, fresh: bool, poller: Option<Arc<dyn Poller>>) -> Self {
        let ws = Workspace::open(Opening {
            dir: dir.clone(),
            version: "0.0.0-test".into(),
            host: Arc::new(Headless::default()),
            scrub: None,
            closing: CancellationToken::new(),
        })
        .expect("a workspace");
        let engine = Arc::new(Scripted::default());
        ws.put_engine(engine.clone());
        if fresh {
            let mut state = ws.write();
            for (id, name) in STARTERS {
                let bot: Bot = serde_json::from_value(json!({"id": id, "name": name, "role": "Helper", "instructions": "Help."})).expect("a bot");
                state.bots_mut().push(bot);
            }
            for (id, _) in STARTERS {
                state.push_chat(Chat { id: bk_base::uuid(), bot_id: id.into(), title: Some("Main chat".into()), main: Some(true), ..Chat::default() });
            }
        }
        let mut registry = Registry::default();
        let workflows = bk_workflows::install(&ws, &mut registry);
        let github = install_with(&ws, &mut registry, &workflows, Arc::new(NoGh));
        ws.set_registry(registry);
        let server = Server::start().await;
        let relay = Arc::new(FakeRelay::default());
        *relay.token.lock() = Some("ghs_madeUpInstallationToken1234567890".into());
        github.set_relay(relay.clone());
        github.set_api_base(&server.base);
        if let Some(poller) = poller {
            github.set_poller(poller);
        }
        for feature in ws.every_feature() {
            feature.migrate(&mut ws.write());
        }
        for feature in ws.every_feature() {
            feature.start(&ws);
        }
        Self { ws, workflows, github, engine, relay, server, dir, _temp: None }
    }

    /// The host stops and starts again on the same folder: what was written stays, what was in memory does not.
    pub async fn restart(self) -> Self {
        self.restart_with(None).await
    }

    /// The same with a poller in place before the features start, so it makes the look that is due at once after a restart.
    pub async fn restart_polling(self, poller: Arc<dyn Poller>) -> Self {
        self.restart_with(Some(poller)).await
    }

    async fn restart_with(self, poller: Option<Arc<dyn Poller>>) -> Self {
        let dir = self.dir.clone();
        let temp = self._temp;
        self.ws.store().stop().await.expect("the state saved");
        let mut world = Self::open_polling(dir, false, poller).await;
        world._temp = temp;
        world
    }

    pub async fn call(&self, name: &str, args: Vec<Value>) -> Result<Value> {
        self.call_as(name, args, Caller::local()).await
    }

    pub async fn call_as(&self, name: &str, args: Vec<Value>, caller: Caller) -> Result<Value> {
        let call = Call { ws: self.ws.clone(), method: name.into(), args: Args(args), caller, cancel: CancellationToken::new() };
        let Some(answer) = self.ws.registry().dispatch(call) else { panic!("no call named {name}") };
        answer.await
    }

    /// A workflow with one GitHub trigger and one output into a chat.
    pub async fn github_workflow(&self, name: &str, config: Value) -> String {
        let nodes = vec![
            json!({"id": "t", "kind": "trigger", "triggerKind": "github", "label": "GitHub", "config": config}),
            json!({"id": "o", "kind": "output", "label": "Say", "config": {"destination": "chat", "botId": "pip", "template": "{{event}} {{repository}}#{{number}}"}}),
        ];
        let edges = vec![json!({"id": "t-o", "from": "t", "to": "o"})];
        let made = self.call("workflowCreate", vec![json!({"name": name, "nodes": nodes, "edges": edges})]).await.expect("a workflow");
        made.text("id").expect("an id").to_owned()
    }

    /// The rows of the ledger of a workflow, newest first.
    pub fn deliveries(&self, workflow: &str) -> Vec<Value> {
        let mut state = self.ws.write();
        bk_github::ledger::list_github_deliveries(&mut state, workflow, None, &json!(200))
    }

    /// The raw rows of the ledger, with the marks of a claim.
    pub fn raw_deliveries(&self) -> Vec<Value> {
        self.ws.read().key("workflowGithubDeliveries").as_array().cloned().unwrap_or_default()
    }

    pub fn runs(&self) -> Vec<Value> {
        self.ws.read().docs(bk_state::Docs::WorkflowRuns).to_vec()
    }

    /// Waits until no run is running.
    pub async fn settled(&self) {
        for _ in 0..500 {
            if !self.runs().iter().any(|run| matches!(run.text("status"), Some("running" | "queued"))) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("a run never settled");
    }
}

/// A webhook frame as the relay pushes it.
pub fn frame(delivery_id: &str, event: &str, repository: &str, payload: Value) -> Value {
    json!({"deliveryId": delivery_id, "event": event, "repository": repository, "payload": payload, "receivedAt": "2026-01-01T00:00:00.000Z"})
}

/// An `issue_comment` payload.
pub fn comment_payload(repository: &str, number: i64, id: i64, login: &str, body: &str) -> Value {
    json!({
        "action": "created",
        "repository": {"full_name": repository},
        "issue": {"number": number, "title": "A bug", "html_url": format!("https://github.com/{repository}/issues/{number}"), "state": "open", "user": {"login": "reporter"}},
        "comment": {"id": id, "body": body, "html_url": format!("https://github.com/{repository}/issues/{number}#issuecomment-{id}"), "user": {"login": login, "type": "User"}},
        "sender": {"login": login, "type": "User"},
    })
}
