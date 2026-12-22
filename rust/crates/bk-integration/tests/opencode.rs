#![cfg(feature = "plans")]

//! The production OpenCode relay against a scripted HTTP and SSE peer on loopback.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};

use anyhow::{Context, Result, ensure};
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, Method, StatusCode, Uri},
    response::{IntoResponse, Response, Sse, sse::Event},
};
use bk_gateway::{PlanError, opencode::OpenCodeRelay, seams::BoxFuture};
use bk_integration::opencode::Relay;
use bk_plans::{
    cli::{Login, Machine},
    held::Held,
    opencode_server::{Server, Settings},
    resolver::{CliOptions, ProviderCli},
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};
use tokio::{
    net::TcpListener,
    sync::{broadcast, mpsc},
    task::JoinHandle,
    time::timeout,
};
use tokio_util::sync::CancellationToken;

const MODEL: &str = "fixture/loopback";
const LIMIT: Duration = Duration::from_secs(10);

#[derive(Clone, Copy)]
enum Reply {
    Tool,
    Text(&'static str, &'static str),
    Wait,
}

#[derive(Default)]
struct Script {
    replies: VecDeque<Reply>,
    imports: Vec<Value>,
    prompts: Vec<(String, Value)>,
    actions: Vec<(&'static str, String)>,
    mcps: HashMap<String, Value>,
    registered: HashSet<String>,
    sessions: HashSet<String>,
    active: HashMap<String, (usize, Reply)>,
    unexpected: Vec<String>,
}

struct Peer {
    script: Mutex<Script>,
    events: broadcast::Sender<Value>,
}

impl Peer {
    fn event(&self, session: &str, step: usize, kind: &str, mut data: Value) {
        data["sessionID"] = json!(session);
        data["assistantMessageID"] = json!(format!("msg_{step}"));
        self.events.send(json!({"type": kind, "data": data})).expect("the SSE stream must be open before the prompt is posted");
    }

    fn send_prompt(&self, session: &str, step: usize, reply: Reply, mcp: Option<&str>) {
        match reply {
            Reply::Tool => {
                self.event(
                    session,
                    step,
                    "session.tool.called",
                    json!({
                        "id": "call_lookup", "name": format!("{}_lookup", mcp.expect("the tool must be registered before the prompt")),
                        "input": {"key": "sample"}
                    }),
                );
            }
            Reply::Text(first, second) => {
                self.event(session, step, "session.text.delta", json!({"delta": first}));
                self.event(session, step, "session.text.delta", json!({"delta": second}));
                self.event(session, step, "session.step.ended", json!({"finish": "stop", "tokens": {"input": 5, "output": 2}}));
            }
            Reply::Wait => self.event(session, step, "session.text.delta", json!({"delta": "Still working"})),
        }
    }
}

async fn opencode(State(peer): State<Arc<Peer>>, method: Method, uri: Uri, headers: HeaderMap, body: Bytes) -> Response {
    // Basic authentication for opencode:fixture-password, not a provider credential.
    if headers.get("authorization").and_then(|value| value.to_str().ok()) != Some("Basic b3BlbmNvZGU6Zml4dHVyZS1wYXNzd29yZA==") {
        return (StatusCode::UNAUTHORIZED, "missing fixture authorization").into_response();
    }
    let path: Vec<_> = uri.path().trim_start_matches('/').split('/').collect();
    if method == Method::GET && path == ["api", "event"] {
        let events = peer.events.subscribe();
        let connected = stream::once(async { json!({"type": "server.connected", "data": {}}) });
        let events = stream::unfold(events, |mut rx| async move { rx.recv().await.ok().map(|event| (event, rx)) });
        return Sse::new(connected.chain(events).map(|event| Ok::<_, Infallible>(Event::default().data(event.to_string())))).into_response();
    }
    let body = if body.is_empty() { Value::Null } else { serde_json::from_slice(&body).expect("OpenCode request JSON") };
    let mut script = peer.script.lock().unwrap();
    let data = match (method.clone(), path.as_slice()) {
        (Method::POST, ["api", "session"]) => {
            assert!(script.sessions.insert("ses_probe".into()));
            json!({"id": "ses_probe", "projectID": "fixture-project"})
        }
        (Method::POST, ["api", "experimental", "session", "import"]) => {
            let id = body["info"]["id"].as_str().expect("import must name its session");
            assert!(script.sessions.insert(id.to_owned()), "cannot import {id} before deleting the previous turn");
            script.imports.push(body.clone());
            body["info"].clone()
        }
        (Method::PUT, ["api", "experimental", "mcp", name]) => {
            script.mcps.insert((*name).into(), body["config"].clone());
            script.registered.insert((*name).into());
            json!({})
        }
        (Method::DELETE, ["api", "experimental", "mcp", name]) => {
            assert!(script.registered.remove(*name), "removed an unknown MCP server");
            json!({})
        }
        (Method::PUT, ["api", "experimental", "session", id, "instructions", "entries", "botkins"]) => {
            assert!(script.sessions.contains(*id));
            assert!(body["value"].as_str().is_some_and(|text| text.starts_with("Fixture instructions.")));
            json!({})
        }
        (Method::POST, ["api", "session", id, "prompt"]) => {
            assert!(script.sessions.contains(*id), "prompt must target an imported session");
            let reply = script.replies.pop_front().expect("unexpected extra prompt");
            let step = script.prompts.len() + 1;
            script.prompts.push(((*id).into(), body));
            assert!(script.active.insert((*id).into(), (step, reply)).is_none());
            let mcp = script.registered.iter().next().map(String::as_str);
            peer.send_prompt(id, step, reply, mcp);
            json!({"id": format!("prompt_{step}")})
        }
        (Method::POST, ["api", "session", id, "interrupt"]) => {
            script.actions.push(("interrupt", (*id).into()));
            if let Some(&(step, Reply::Tool)) = script.active.get(*id) {
                peer.event(id, step, "session.step.failed", json!({"error": {"type": "aborted"}, "tokens": {"input": 4, "output": 1}}));
            }
            json!({})
        }
        (Method::DELETE, ["api", "session", id]) => {
            assert!(script.sessions.remove(*id), "deleted an unknown session");
            script.active.remove(*id);
            script.actions.push(("delete", (*id).into()));
            json!({})
        }
        _ => {
            script.unexpected.push(format!("{method} {uri}"));
            return (StatusCode::NOT_FOUND, Json(json!({"message": format!("Unexpected fixture route: {method} {uri}")}))).into_response();
        }
    };
    Json(json!({"data": data})).into_response()
}

struct Fixture {
    relay: Relay,
    peer: Arc<Peer>,
    task: JoinHandle<std::io::Result<()>>,
    _dir: tempfile::TempDir,
}

impl Fixture {
    async fn start(replies: impl IntoIterator<Item = Reply>) -> Result<Self> {
        let peer =
            Arc::new(Peer { script: Mutex::new(Script { replies: replies.into_iter().collect(), ..Script::default() }), events: broadcast::channel(32).0 });
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let url = format!("http://{}", listener.local_addr()?);
        let app = Router::new().fallback(opencode).with_state(peer.clone());
        let task = tokio::spawn(async move { axum::serve(listener, app).await });
        let dir = tempfile::tempdir()?;
        let cli = ProviderCli::new(CliOptions {
            command: "unused-opencode-fixture".into(),
            id: "opencode".into(),
            data_dir: None,
            machine: Machine {
                env: Default::default(),
                home: dir.path().to_string_lossy().into_owned(),
                platform: "linux".into(),
                system_dirs: Some(vec![]),
                login: Some(Login::default()),
            },
            override_path: None,
            bundled: None,
            prefer: None,
            held: Held::new(),
        });
        let mut settings = Settings::new(dir.path().join("server"));
        settings.connect = Some((url, "fixture-password".into()));
        Ok(Self { relay: Relay::new(Server::new(cli, settings), dir.path().join("relay")), peer, task, _dir: dir })
    }

    async fn finish(&self) -> Result<()> {
        {
            let script = self.peer.script.lock().unwrap();
            assert!(script.replies.is_empty(), "some scripted prompts never arrived");
            assert!(script.sessions.is_empty(), "leaked OpenCode sessions: {:?}", script.sessions);
            assert!(script.registered.is_empty(), "leaked MCP registrations: {:?}", script.registered);
            assert!(script.unexpected.is_empty(), "unexpected OpenCode requests: {:?}", script.unexpected);
        }
        timeout(LIMIT, self.relay.shutdown()).await.context("shutting down the relay")?;
        Ok(())
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn request(key: &str, first: &str) -> Value {
    json!({
        "model": MODEL, "prompt_cache_key": key, "stream": true,
        "messages": [{"role": "system", "content": "Fixture instructions."}, {"role": "user", "content": first}],
        "tools": [{"type": "function", "function": {"name": "lookup", "description": "Fixture only", "parameters": {"type": "object"}}}]
    })
}

fn chunks() -> (bk_gateway::opencode::Emit, mpsc::Receiver<Value>) {
    let (tx, rx) = mpsc::channel(16);
    let emit = move |chunk| -> BoxFuture<Result<(), PlanError>> {
        Box::pin(std::future::ready(tx.try_send(chunk).map_err(|_| PlanError::new(500, "api_error", "fixture receiver full or closed"))))
    };
    (Arc::new(emit), rx)
}

fn remaining(rx: &mut mpsc::Receiver<Value>) -> Vec<Value> {
    std::iter::from_fn(|| rx.try_recv().ok()).collect()
}

fn assert_chunks(chunks: &[Value], deltas: &[Value], finish: &str, usage: i64) {
    assert_eq!(chunks.len(), deltas.len() + 2, "{chunks:?}");
    let id = chunks[0]["id"].as_str().expect("completion id");
    let created = chunks[0]["created"].as_u64().expect("completion timestamp");
    assert!(!id.is_empty());
    for (chunk, delta) in chunks.iter().zip(deltas) {
        assert_eq!(chunk["choices"], json!([{"index": 0, "delta": delta, "finish_reason": null}]));
    }
    for chunk in chunks {
        assert_eq!(chunk["id"], id);
        assert_eq!(chunk["created"], created);
        assert_eq!(chunk["model"], MODEL);
        assert_eq!(chunk["object"], "chat.completion.chunk");
    }
    assert_eq!(chunks[deltas.len()]["choices"], json!([{"index": 0, "delta": {}, "finish_reason": finish}]));
    assert_eq!(chunks[deltas.len() + 1]["choices"], json!([]));
    assert_eq!(chunks[deltas.len() + 1]["usage"]["total_tokens"], usage);
}

async fn text_turn(relay: &Relay, body: Value, first: &str, second: &str) -> Result<()> {
    let (emit, mut rx) = chunks();
    timeout(LIMIT, relay.turn(body, emit, CancellationToken::new())).await.context("waiting for the text turn")??;
    assert_chunks(&remaining(&mut rx), &[json!({"role": "assistant", "content": first}), json!({"content": second})], "stop", 7);
    Ok(())
}

#[tokio::test]
async fn relays_tool_and_text_turns_with_conversation_scoped_imports() -> Result<()> {
    let fixture =
        Fixture::start([Reply::Tool, Reply::Text("Separate ", "reply"), Reply::Text("Tool result ", "received"), Reply::Text("Fresh ", "reply")]).await?;
    let (emit, mut rx) = chunks();
    let body = request("conversation-a", "Look up sample.");
    let turn = fixture.relay.turn(body.clone(), emit, CancellationToken::new());
    let fake_tool = async {
        let first = rx.recv().await.context("the tool name must stream before the step ends")?;
        let (id, name, config) = {
            let script = fixture.peer.script.lock().unwrap();
            let (name, config) = script.mcps.iter().next().context("missing MCP registration")?;
            (script.prompts[0].0.clone(), name.clone(), config.clone())
        };
        assert_eq!(config["type"], "remote");
        assert_eq!(config["oauth"], false);
        assert_eq!(config["codemode"], false);
        let url = reqwest::Url::parse(config["url"].as_str().context("missing MCP URL")?)?;
        ensure!(url.scheme() == "http" && url.host_str() == Some("127.0.0.1"), "MCP must stay on loopback");
        let client = reqwest::Client::builder().no_proxy().redirect(reqwest::redirect::Policy::none()).build()?;
        let rpc = |method, params| {
            let mut post = client.post(url.clone()).json(&json!({"jsonrpc": "2.0", "id": 1, "method": method, "params": params}));
            if let Some(headers) = config["headers"].as_object() {
                for (header, value) in headers {
                    post = post.header(header.as_str(), value.as_str().expect("MCP header must be a string"));
                }
            }
            post
        };
        let listed: Value = rpc("tools/list", json!({})).send().await?.error_for_status()?.json().await?;
        assert_eq!(listed["result"]["tools"][0]["name"], "lookup");
        assert_eq!(listed["result"]["tools"].as_array().unwrap().len(), 1);
        let pending = rpc("tools/call", json!({"name": "lookup", "arguments": {"key": "sample"}})).send().await?.error_for_status()?;
        fixture.peer.event(&id, 1, "session.step.streamed", json!({}));
        let reply: Value = pending.json().await?;
        assert_eq!(reply["result"]["isError"], true, "the named tool must be refused, not executed: {reply}");
        let refusal = reply.pointer("/result/content/0/text").and_then(Value::as_str).context("missing MCP refusal")?;
        assert!(refusal.contains("runs its own tools"), "{refusal}");
        Ok::<_, anyhow::Error>((first, name))
    };
    let ((), (first, mcp)) = timeout(LIMIT, async { tokio::try_join!(async { turn.await.context("relay tool turn") }, fake_tool) })
        .await
        .context("waiting for the tool turn and the MCP refusal")??;
    let tool_chunks = [vec![first], remaining(&mut rx)].concat();
    assert_chunks(
        &tool_chunks,
        &[
            json!({"role": "assistant", "tool_calls": [{"index": 0, "id": "call_lookup", "type": "function", "function": {"name": "lookup", "arguments": ""}}]}),
            json!({"tool_calls": [{"index": 0, "function": {"arguments": "{\"key\":\"sample\"}"}}]}),
        ],
        "tool_calls",
        5,
    );

    text_turn(&fixture.relay, request("conversation-b", "Unrelated question."), "Separate ", "reply").await?;
    let mut next = body;
    next["messages"].as_array_mut().unwrap().extend([
        json!({"role": "assistant", "tool_calls": [{"id": "call_lookup", "type": "function", "function": {"name": "lookup", "arguments": "{\"key\":\"sample\"}"}}]}),
        json!({"role": "tool", "tool_call_id": "call_lookup", "content": "Caller supplied the result."}),
    ]);
    text_turn(&fixture.relay, next, "Tool result ", "received").await?;
    text_turn(&fixture.relay, request("conversation-c", "Look up sample."), "Fresh ", "reply").await?;
    fixture.finish().await?;

    let script = fixture.peer.script.lock().unwrap();
    let [first, other, next, same_prompt] = script.imports.as_slice() else { panic!("expected exactly four session imports") };
    let id = first["info"]["id"].as_str().unwrap();
    let other_id = other["info"]["id"].as_str().unwrap();
    let same_prompt_id = same_prompt["info"]["id"].as_str().unwrap();
    assert_eq!(next["info"]["id"], id, "the conversation's cache key must reuse the import id");
    assert_eq!(HashSet::from([id, other_id, same_prompt_id]).len(), 3, "different cache keys must not share an import id, even with identical prompts");
    for import in [first, other, next, same_prompt] {
        let permissions = import["info"]["permissions"].as_array().expect("imported permissions");
        assert_eq!(permissions.len(), 2);
        assert_eq!(permissions[0], json!({"action": "*", "resource": "*", "effect": "deny"}));
        let prefix = permissions[1]["action"].as_str().and_then(|action| action.strip_suffix("_*")).expect("allow rule must name the MCP prefix");
        assert!(script.mcps.contains_key(prefix));
        assert_eq!(permissions[1]["effect"], "allow");
        assert_eq!(permissions[1]["resource"], "*");
        assert_eq!(import["info"]["projectID"], "fixture-project");
    }
    assert_eq!(first["info"]["permissions"][1]["action"], format!("{mcp}_*"));
    assert_eq!(next["info"]["permissions"][1], first["info"]["permissions"][1], "the MCP prefix must survive the continuation");
    assert_ne!(other["info"]["permissions"][1], first["info"]["permissions"][1]);
    assert_eq!(first["messages"], json!([]));
    assert_eq!(other["messages"], json!([]));
    let part = &next["messages"][1]["content"][0];
    assert_eq!(part["name"], format!("{mcp}_lookup"));
    assert_eq!(part["executed"], false);
    assert_eq!(part["state"], json!({"status": "completed", "input": {"key": "sample"}, "content": [{"type": "text", "text": "Caller supplied the result."}]}));
    assert_eq!(
        script.prompts.iter().map(|(id, body)| (id.as_str(), body["text"].as_str().unwrap())).collect::<Vec<_>>(),
        [(id, "Look up sample."), (other_id, "Unrelated question."), (id, "Continue from the tool results above."), (same_prompt_id, "Look up sample.")]
    );
    assert_eq!(
        script.actions.iter().map(|(action, id)| (*action, id.as_str())).collect::<Vec<_>>(),
        [("delete", "ses_probe"), ("interrupt", id), ("delete", id), ("delete", other_id), ("delete", id), ("delete", same_prompt_id)]
    );
    Ok(())
}

#[tokio::test]
async fn cancellation_interrupts_and_removes_the_live_session() -> Result<()> {
    let fixture = Fixture::start([Reply::Wait]).await?;
    let (emit, mut rx) = chunks();
    let cancel = CancellationToken::new();
    let turn = fixture.relay.turn(request("cancelled", "Wait for cancellation."), emit, cancel.clone());
    let stop = async {
        let first = rx.recv().await.context("no live chunk before cancellation")?;
        assert_eq!(first["choices"][0]["delta"], json!({"role": "assistant", "content": "Still working"}));
        cancel.cancel();
        Ok::<_, anyhow::Error>(())
    };
    let (answer, stopped) = timeout(LIMIT, async { tokio::join!(turn, stop) }).await.context("waiting for the cancelled turn")?;
    stopped?;
    assert_eq!(answer.expect_err("the turn must be cancelled, not completed").status, 499);
    assert!(remaining(&mut rx).is_empty(), "cancellation must not stream a successful finish");
    fixture.finish().await?;
    let script = fixture.peer.script.lock().unwrap();
    let id = script.imports[0]["info"]["id"].as_str().unwrap();
    assert_eq!(script.actions, [("delete", "ses_probe".into()), ("interrupt", id.into()), ("delete", id.into())]);
    Ok(())
}
