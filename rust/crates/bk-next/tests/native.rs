//! Exercise the Rust turn through the harness contract. The only model endpoint is
//! a loopback stream. The fake engine in the shared rig must stay idle.

#[path = "native/completion.rs"]
mod completion;
#[path = "native/parallel.rs"]
mod parallel;
#[path = "native/projection.rs"]
mod projection;
mod support;

use std::{
    convert::Infallible,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    Router,
    body::{Body, Bytes},
    http::{HeaderMap, StatusCode},
    response::Response,
    routing::post,
};
use bk_next::{
    gateway::{Address, Connection, ModelFacts, Scripted as ScriptedGateway, Wire},
    registry::SESSION_HEADER,
    workspace::testing::Seen,
};
use bk_proto::session::{Spec, ToolAnswer, ToolCard, call};
use serde_json::{Value, json};
use support::{Rig, eventually};
use tokio::{net::TcpListener, task::JoinHandle, time::timeout};
use tokio_util::sync::CancellationToken;

struct Replay {
    rig: Rig,
    requests: Arc<Mutex<Vec<Value>>>,
    server: JoinHandle<()>,
}

impl Drop for Replay {
    fn drop(&mut self) {
        self.server.abort();
        self.rig.fake.shutdown();
    }
}

impl Replay {
    async fn start(script: impl Fn(usize, &Value) -> Vec<Value> + Send + Sync + 'static) -> Self {
        Self::start_wire(Wire::Responses, "/botkins/c/chatgpt/responses", script).await
    }

    async fn start_wire(wire: Wire, path: &str, script: impl Fn(usize, &Value) -> Vec<Value> + Send + Sync + 'static) -> Self {
        Self::start_using(wire, path, script, None).await
    }

    async fn start_using(
        wire: Wire,
        path: &str,
        script: impl Fn(usize, &Value) -> Vec<Value> + Send + Sync + 'static,
        compute: Option<Arc<bk_compute::Compute>>,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = Address { base_url: format!("http://{}", listener.local_addr().unwrap()), secret: "test-gateway-secret".into() };
        let requests = Arc::new(Mutex::new(Vec::new()));
        let (log, script) = (requests.clone(), Arc::new(script));
        let respond = move |headers: HeaderMap, bytes: Bytes| {
            let (log, script) = (log.clone(), script.clone());
            async move {
                if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some("Bearer test-gateway-secret") || !headers.contains_key(SESSION_HEADER) {
                    return Err(StatusCode::UNAUTHORIZED);
                }
                let body: Value = serde_json::from_slice(&bytes).map_err(|_| StatusCode::BAD_REQUEST)?;
                let step = {
                    let mut log = log.lock().unwrap();
                    log.push(body.clone());
                    log.len()
                };
                let frames = script(step, &body);
                // A script can refuse a request instead of streaming a reply.
                if let Some(status) = frames.first().and_then(|frame| frame["httpStatus"].as_u64()) {
                    if let Some(retry) = frames[0]["retryAfter"].as_str() {
                        return Ok(Response::builder().status(status as u16).header("retry-after", retry).body(Body::empty()).unwrap());
                    }
                    return Err(StatusCode::from_u16(status as u16).unwrap());
                }
                let frames = tokio_stream::StreamExt::then(tokio_stream::iter(frames), |frame| async move {
                    if frame["holdStream"] == true {
                        std::future::pending::<()>().await;
                    }
                    Ok::<_, Infallible>(Bytes::from(format!("data: {frame}\n\n")))
                });
                Ok(Response::builder().header("content-type", "text/event-stream").body(Body::from_stream(frames)).unwrap())
            }
        };
        let app = Router::new().route(path, post(respond));
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let connection = Connection {
            name: path.strip_prefix("/botkins/c/").unwrap().split('/').next().unwrap().into(),
            display: None,
            wire: Some(wire),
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
        };
        let rig = Rig::with(|options| {
            let gateway = Arc::new(ScriptedGateway::new(address, vec![connection]));
            *options = bk_next::host::Options::native(options.data_dir.clone(), options.workspace.clone(), gateway);
            assert!(options.install.is_none() && options.launcher.is_none());
            options.compute = compute;
        })
        .await;
        Self { rig, requests, server }
    }

    fn requests(&self) -> Vec<Value> {
        assert!(self.rig.host.running().is_none());
        assert!(self.rig.fake.requests().is_empty());
        self.requests.lock().unwrap().clone()
    }

    fn spec(&self) -> Spec {
        let mut spec = self.rig.spec("chat");
        spec.bot_id = Some("owner-bot".into());
        spec.tools.push(ToolCard {
            name: "probe".into(),
            description: "Report a test value.".into(),
            parameters: json!({"type":"object","properties":{}}),
            ..ToolCard::default()
        });
        spec
    }
}

fn completed(item: &Value) -> Value {
    json!({"type": "response.completed", "response": {
        "status": "completed", "model": "m1", "output": [item],
        "usage": {"input_tokens": 20, "output_tokens": 4, "input_tokens_details": {"cached_tokens": 8}}
    }})
}

fn tool(name: &str, args: Value) -> Vec<Value> {
    let item = json!({"type":"function_call", "id":"fc1", "call_id":"c1", "name":name, "arguments":args.to_string(), "status":"completed"});
    vec![json!({"type":"response.output_item.done","output_index":0,"item":item}), completed(&item)]
}

fn probe(body: &Value) -> Vec<Value> {
    let schema = body["tools"].as_array().unwrap().iter().find(|tool| tool["name"].as_str().is_some_and(|name| name.ends_with("_probe"))).unwrap();
    tool(schema["name"].as_str().unwrap(), json!({}))
}

fn answer(first: &str, last: &str) -> Vec<Value> {
    let item = json!({"type":"message","id":"m","role":"assistant","status":"completed",
        "content":[{"type":"output_text","text":format!("{first}{last}")}]});
    vec![
        json!({"type":"response.output_text.delta","output_index":0,"delta":first}),
        json!({"type":"response.output_text.delta","output_index":0,"delta":last}),
        completed(&item),
    ]
}

#[tokio::test]
async fn only_the_first_started_tool_gets_the_phase_of_its_sample() {
    let replay = Replay::start(|step, body| {
        let tool = |name: &str, id: &str| json!({"type":"function_call","call_id":id,"name":name,"arguments":"{}"});
        let name = body["tools"].as_array().unwrap().iter().find_map(|t| t["name"].as_str().filter(|n| n.ends_with("_render_card"))).unwrap();
        let items = match step {
            1 => vec![
                json!({"type":"message","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]}),
                tool("unavailable", "miss"),
                tool(name, "first"),
                tool(name, "next"),
            ],
            2 => vec![
                json!({"type":"message","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"Here."}]}),
                tool("unavailable", "refused"),
            ],
            3 => vec![tool(name, "other")],
            _ => return answer("Finished", "."),
        };
        vec![json!({"type":"response.completed","response":{"status":"completed","output":items}})]
    })
    .await;
    let mut spec = replay.spec();
    spec.tools.last_mut().unwrap().name = "render_card".into();
    replay.rig.open_spec(spec).await;
    replay.rig.send("chat", "t1", "Show a card.").await.unwrap();
    let starts = replay.rig.workspace.events("tool.execution_start");
    assert_eq!(starts.len(), 3);
    assert_eq!(starts[0].data["toolCallId"], "first");
    assert_eq!(starts[0].data["phase"], "commentary");
    assert!(starts[1..].iter().all(|start| start.data.get("phase").is_none()));
}

#[tokio::test]
async fn receipts_precede_continuation_and_tool_and_stream_secrets_stay_hidden() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Result test-cre", "dential.") }).await;
    let rig = &replay.rig;
    rig.call(call::SECRETS, json!({"texts":["test-credential"]})).await.unwrap();
    *rig.workspace.on_tool.lock().unwrap() =
        Some(Box::new(|_| ToolAnswer { content: vec![json!({"type":"text","text":"Saw test-credential and test-gateway-secret"})], is_error: false }));
    rig.open_spec(replay.spec()).await;
    rig.call(call::GET_READY, json!({"sessionId":"chat"})).await.unwrap();
    assert!(replay.requests().is_empty());
    let sent = rig.send("chat", "t1", "Check the result.").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0]["store"], false);
    let output = requests[1]["input"].as_array().unwrap().last().unwrap();
    assert_eq!(output, &json!({"type":"function_call_output","call_id":"c1","output":"Saw ••• and •••"}));
    let log = rig.workspace.log();
    let position = |check: fn(&Seen) -> bool| log.iter().position(check).unwrap();
    let start = position(|item| matches!(item, Seen::Event(e) if e.kind == "tool.execution_start" && e.data["toolCallId"] == "c1"));
    let saved = position(|item| matches!(item, Seen::Started { call, name } if call == "c1" && name == "probe"));
    let ran = position(|item| matches!(item, Seen::Tool { name, .. } if name == "probe"));
    let receipt = position(|item| matches!(item, Seen::Event(e) if e.kind == "tool.execution_complete" && e.data["toolCallId"] == "c1"));
    let reply = position(|item| matches!(item, Seen::Event(e) if e.kind == "assistant.message_delta"));
    assert!(start < saved && saved < ran && ran < receipt && receipt < reply);
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["result"]["content"], "Saw ••• and •••");
    let deltas: String = rig.workspace.events("assistant.message_delta").iter().filter_map(|event| event.data["deltaContent"].as_str()).collect();
    assert_eq!(deltas, "Result •••.");
    assert_eq!(sent.text, deltas);
}

#[tokio::test]
async fn messages_wire_continues_with_the_matching_tool_result() {
    for source in ["chatgpt", "botkins-claude", "botkins-copilot-claude"] {
        let replay = Replay::start_wire(Wire::AnthropicMessages, &format!("/botkins/c/{source}/v1/messages"), |step, body| {
            let (block, reason) = if step == 1 {
                let probe = body["tools"].as_array().unwrap().iter().find(|t| t["name"].as_str().is_some_and(|n| n.ends_with("_probe"))).unwrap();
                (json!({"type":"tool_use","id":"call1","name":probe["name"],"input":{}}), "tool_use")
            } else {
                (json!({"type":"text","text":"Done."}), "end_turn")
            };
            vec![
                json!({"type":"message_start","message":{"model":"m1","role":"assistant","content":[],"usage":{"input_tokens":12,"output_tokens":1}}}),
                json!({"type":"content_block_start","index":0,"content_block":block}),
                json!({"type":"content_block_stop","index":0}),
                json!({"type":"message_delta","delta":{"stop_reason":reason},"usage":{"output_tokens":6}}),
                json!({"type":"message_stop"}),
            ]
        })
        .await;
        let rig = &replay.rig;
        *rig.workspace.on_tool.lock().unwrap() = Some(Box::new(|_| ToolAnswer { content: vec![json!({"type":"text","text":"Ready"})], is_error: false }));
        let mut spec = replay.spec();
        spec.model.insert("source".into(), json!(source));
        rig.open_spec(spec).await;
        let sent = rig.send("chat", "t1", "Check the result.").await.unwrap();
        assert_eq!(sent.text, "Done.");
        let requests = replay.requests();
        assert_eq!(requests.len(), 2);
        let reply = requests[1]["messages"].as_array().unwrap().last().unwrap();
        let result = &reply["content"][0];
        assert_eq!(result["type"], "tool_result");
        assert_eq!(result["tool_use_id"], "call1");
        assert_eq!(result["content"], "Ready");
        for body in &requests {
            let tool = body["tools"].as_array().unwrap().last().unwrap();
            let user = body["messages"].as_array().unwrap().last().unwrap();
            let part = user["content"].as_array().unwrap().last().unwrap();
            for block in [tool, &body["system"][0], part] {
                assert_eq!(block["cache_control"].as_object().is_some(), source != "chatgpt", "{source} {block}");
            }
        }
    }
}

#[tokio::test]
async fn an_item_without_a_completed_response_never_executes() {
    let replay = Replay::start(|step, body| {
        if step > 1 {
            return answer("Asked ", "again.");
        }
        let mut frames = probe(body);
        frames.pop();
        frames
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let sent = rig.send("chat", "t1", "Check.").await.expect("the reply was asked for again");
    assert_eq!(sent.text, "Asked again.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[0], requests[1], "nothing of the broken reply is kept");
    assert!(rig.workspace.events("tool.execution_start").is_empty());
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Tool { .. } | Seen::Started { .. })));
}

fn refuse(status: u64) -> Vec<Value> {
    vec![json!({"httpStatus": status})]
}

#[tokio::test]
async fn a_provider_in_trouble_is_asked_again_without_repeating_a_tool() {
    let replay = Replay::start(|step, body| match step {
        1 | 3 => refuse(503),
        2 => probe(body),
        4 => vec![json!({"type":"response.failed","response":{"status":"failed","error":{"code":"server_error"}}})],
        _ => answer("All ", "done."),
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let answer = rig.call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"measureOutcomes":true,"prompt":"Check."}})).await.unwrap();
    assert_eq!(answer["text"], "All done.");
    let trace = measured(rig);
    assert_eq!(trace["attempts"], 5);
    assert_eq!(trace["accepted"], 2);
    assert_eq!(trace["unknownUsage"], 3);
    assert_eq!(trace["unknownPrice"], 5);
    assert_eq!(trace["tokens"], json!({"fresh":24,"read":16,"write":0,"output":8}));
    assert_eq!(trace["rows"][0]["status"], 503);
    assert_eq!(trace["rows"][3]["accepted"], false);
    assert_eq!(trace["rows"][4]["purpose"], "repetition");
    let requests = replay.requests();
    assert_eq!(requests.len(), 5);
    assert_eq!(requests[0], requests[1]);
    assert!(requests[2] == requests[3] && requests[3] == requests[4]);
    assert_eq!(rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { .. })).count(), 1);
    // The person sees that it is trying, and the notice goes once it went through.
    let notices: Vec<String> = rig.workspace.events("assistant.intent").iter().map(|event| event.data["intent"].as_str().unwrap().to_owned()).collect();
    assert_eq!(notices, ["Retrying…", "", "Retrying…", "Retrying…", ""]);
}

#[tokio::test]
async fn short_limit_retries_only_the_unseen_synthesis_once_after_a_file_read() {
    let experiment = bk_base::experiments::enabled("short-limit");
    for (permit, read, header, reject_twice) in [
        (true, true, "0", false),
        (true, true, "0", true),
        (false, true, "0", false),
        (true, false, "0", false),
        (true, true, "30", false),
        (true, true, "invalid", false),
        (true, true, "", false),
    ] {
        let replay = Replay::start(move |step, body| match step {
            1 if read => tool("read", json!({"filePath":"record"})),
            1 => probe(body),
            2 => vec![json!({"httpStatus":429,"retryAfter":header})],
            3 if reject_twice => vec![json!({"httpStatus":429,"retryAfter":"0"})],
            _ => answer("Result: ", "ready."),
        })
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.coding = true;
        std::fs::write(std::path::Path::new(&spec.folder).join("record"), "ready").unwrap();
        rig.open_spec(spec).await;
        let sent =
            rig.call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"measureOutcomes":true,"retryShortLimit":permit,"prompt":"Check."}})).await;
        let retry = experiment && permit && read && header == "0";
        let requests = replay.requests();
        assert_eq!(requests.len(), 2 + usize::from(retry), "permit={permit}, read={read}, header={header}");
        assert!(rig.workspace.events("assistant.intent").is_empty());
        assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
        if retry {
            assert_eq!(requests[1], requests[2]);
            assert!(requests[1].to_string().contains("ready"));
        }
        if retry && !reject_twice {
            assert_eq!(sent.unwrap()["text"], "Result: ready.");
            let trace = measured(rig);
            assert_eq!(trace["attempts"], 3);
            assert_eq!(trace["accepted"], 2);
            assert_eq!(trace["unknownUsage"], 1);
            assert_eq!(trace["rows"][1]["status"], 429);
            assert_eq!(trace["rows"][2]["purpose"], "repetition");
        } else {
            assert!(sent.unwrap_err().message.contains("HTTP 429"));
        }
    }
}

#[tokio::test]
async fn a_correction_during_a_short_limit_replaces_the_waiting_request() {
    if !bk_base::experiments::enabled("short-limit") {
        return;
    }
    let replay = Replay::start(|step, body| match step {
        1 => tool("read", json!({"filePath":"record"})),
        2 => vec![json!({"httpStatus":429,"retryAfter":"1"})],
        _ if body["input"].to_string().contains("Answer only yes.") => answer("Ye", "s."),
        _ => answer("Outdated", "."),
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.coding = true;
    std::fs::write(std::path::Path::new(&spec.folder).join("record"), "ready").unwrap();
    rig.open_spec(spec).await;
    let amend = async {
        eventually("the synthesis attempt", || replay.requests.lock().unwrap().len() > 1).await;
        tokio::time::sleep(Duration::from_millis(40)).await;
        assert_eq!(rig.call(call::STEER, json!({"sessionId":"chat","message":{"prompt":"Answer only yes."}})).await.unwrap(), true);
    };
    let send = rig.call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"measureOutcomes":true,"retryShortLimit":true,"prompt":"Check."}}));
    let (sent, ()) = timeout(Duration::from_secs(5), async { tokio::join!(send, amend) }).await.unwrap();
    assert_eq!(sent.unwrap()["text"], "Yes.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 3);
    assert_eq!(requests[2]["input"].to_string().matches("Answer only yes.").count(), 1);
    let trace = measured(rig);
    assert_eq!(trace["rows"][2]["revision"], 1);
    assert_eq!(trace["rows"][2]["purpose"], "decision");
    assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
}

#[tokio::test]
async fn short_limit_does_not_hold_a_stop_or_restart_after_one() {
    if !bk_base::experiments::enabled("short-limit") {
        return;
    }
    let replay =
        Replay::start(|step, _| if step == 1 { tool("read", json!({"filePath":"record"})) } else { vec![json!({"httpStatus":429,"retryAfter":"1"})] }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.coding = true;
    std::fs::write(std::path::Path::new(&spec.folder).join("record"), "ready").unwrap();
    rig.open_spec(spec).await;
    let stop = async {
        eventually("the synthesis attempt", || replay.requests.lock().unwrap().len() > 1).await;
        tokio::time::sleep(Duration::from_millis(40)).await;
        rig.call(call::ABORT, json!({"sessionId":"chat"})).await.unwrap();
    };
    let send = rig.call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"measureOutcomes":true,"retryShortLimit":true,"prompt":"Check."}}));
    let (answer, ()) = timeout(Duration::from_millis(850), async { tokio::join!(send, stop) }).await.unwrap();
    assert_eq!(answer.unwrap()["text"], "");
    assert_eq!(replay.requests().len(), 2);
    assert_eq!(rig.workspace.events("tool.execution_start").len(), 1);
}

#[tokio::test]
async fn a_limit_a_seen_reply_or_a_stop_is_never_asked_again() {
    // A backup model can take over a limit at once, so it isn't waited out.
    let replay = Replay::start(|_, _| refuse(429)).await;
    replay.rig.open_spec(replay.spec()).await;
    let error = replay.rig.send("chat", "t1", "Check.").await.expect_err("a limit");
    assert!(error.message.contains("HTTP 429"), "{error:?}");
    assert_eq!(replay.requests().len(), 1);

    let replay = Replay::start(|_, _| vec![answer("Half", " a reply").remove(0)]).await;
    replay.rig.open_spec(replay.spec()).await;
    let error = replay.rig.send("chat", "t1", "Check.").await.expect_err("a cut reply");
    assert_eq!((error.message.as_str(), error.code.as_deref()), ("The model connection ended before the response was complete.", None));
    assert_eq!(replay.requests().len(), 1);

    let replay = Replay::start(|_, _| refuse(502)).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let stop = async {
        eventually("the first pause", || !rig.workspace.events("assistant.intent").is_empty()).await;
        rig.call(call::ABORT, json!({"sessionId":"chat"})).await.unwrap();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), stop) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "");
    assert_eq!(replay.requests().len(), 1);
}

#[tokio::test]
async fn a_tool_that_is_not_there_is_refused_and_the_turn_goes_on() {
    let replay = Replay::start(|step, body| match step {
        1 => tool("botkins_ask_teammate", json!({"teammate":"Scout","message":"Look"})),
        2 => {
            let mut frames = probe(body);
            for item in [json!(["item"]), json!(["response", "output", 0])] {
                let path = item
                    .as_array()
                    .unwrap()
                    .iter()
                    .fold(String::new(), |path, key| format!("{path}/{}", key.as_str().map_or_else(|| key.to_string(), str::to_owned)));
                for frame in &mut frames {
                    if let Some(call) = frame.pointer_mut(&path) {
                        call["call_id"] = json!("c2");
                    }
                }
            }
            frames
        }
        _ => answer("Found ", "it."),
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    assert_eq!(rig.send("chat", "t1", "Ask Scout.").await.unwrap().text, "Found it.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 3);
    let told = requests[1]["input"].as_array().unwrap().last().unwrap();
    assert_eq!(told["call_id"], "c1");
    let output = told["output"].as_str().unwrap();
    assert!(output.starts_with("Tool failed: There is no tool named botkins_ask_teammate in this turn. Available: ") && output.contains("_probe"), "{output}");
    assert_eq!(rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { .. })).count(), 1);
}

#[tokio::test]
async fn a_model_that_only_calls_what_is_not_there_ends_the_turn() {
    let replay = Replay::start(|step, _| {
        let mut frames = tool("nothing", json!({}));
        frames[0]["item"]["call_id"] = json!(format!("c{step}"));
        frames[1]["response"]["output"][0]["call_id"] = json!(format!("c{step}"));
        frames
    })
    .await;
    replay.rig.open_spec(replay.spec()).await;
    let error = replay.rig.send("chat", "t1", "Go.").await.expect_err("no way forward");
    assert!(error.message.contains("unavailable in this conversation"), "{error:?}");
    assert_eq!(replay.requests().len(), 4);
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn denying_a_write_reports_failure_without_creating_the_file() {
    let replay =
        Replay::start(
            |step, _| {
                if step == 1 { tool("write", json!({"filePath":"result.txt","content":"should not exist"})) } else { answer("Not ", "written.") }
            },
        )
        .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":false})));
    let sent = rig.send("chat", "t1", "Try writing.").await.unwrap();
    assert_eq!(sent.text, "Not written.");
    assert!(!rig.dir.path().join("work/result.txt").exists());
    assert!(rig.workspace.log().iter().any(|item| matches!(item, Seen::Permission(p) if p["kind"] == "write" && p["toolCallId"] == "c1")));
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], false);
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    let output = requests[1]["input"].as_array().unwrap().last().unwrap();
    assert_eq!(output["call_id"], "c1");
    assert!(output["output"].as_str().unwrap().contains("not allowed"));
}

#[tokio::test]
async fn plan_mode_rejects_an_unadvertised_command_before_any_permission() {
    let replay = Replay::start(|step, _| if step == 1 { tool("shell", json!({"command":"echo test"})) } else { answer("A ", "plan.") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.native_plan = true;
    rig.open_spec(spec).await;
    assert_eq!(rig.send("chat", "t1", "Plan only.").await.unwrap().text, "A plan.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert!(requests[1]["input"].as_array().unwrap().last().unwrap()["output"].as_str().unwrap().contains("no tool named shell"));
    for tool in requests[0]["tools"].as_array().unwrap() {
        assert!(matches!(tool["name"].as_str(), Some("read" | "list" | "glob" | "grep")));
    }
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(_) | Seen::Started { .. } | Seen::Tool { .. })));
}

#[tokio::test]
async fn stop_while_saving_a_call_prevents_the_action_and_the_next_model_request() {
    let replay = Replay::start(|_, body| probe(body)).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    *rig.workspace.hold_started.lock().unwrap() = Some(CancellationToken::new());
    let stop = async {
        eventually("waiting for the saved start", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. }))).await;
        rig.call(call::ABORT, json!({"sessionId":"chat"})).await.unwrap();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), stop) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "");
    assert_eq!(replay.requests().len(), 1);
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Tool { .. })));
}

#[tokio::test]
async fn entering_plan_mode_during_admission_blocks_the_pending_workspace_tool() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Plan ", "only.") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let save = CancellationToken::new();
    *rig.workspace.hold_started.lock().unwrap() = Some(save.clone());
    let switch = async {
        eventually("waiting for the saved start", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. }))).await;
        rig.call(call::SET_MODE, json!({"sessionId":"chat","mode":"plan"})).await.unwrap();
        save.cancel();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), switch) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "Plan only.");
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Tool { .. })));
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], false);
    assert_eq!(replay.requests().len(), 2);
}

#[tokio::test]
async fn shell_decisions_are_visible_together_but_actions_wait_for_their_own_approval() {
    let replay = Replay::start(|step, _| {
        if step != 1 {
            return answer("Both ", "closed.");
        }
        let first = tool("shell", json!({"command":"echo first"}))[0]["item"].clone();
        let mut second = tool("shell", json!({"command":"echo second"}))[0]["item"].clone();
        second["id"] = json!("fc2");
        second["call_id"] = json!("c2");
        let mut done = completed(&first);
        done["response"]["output"] = json!([first, second]);
        vec![
            json!({"type":"response.output_item.done","output_index":0,"item":first}),
            json!({"type":"response.output_item.done","output_index":1,"item":second}),
            done,
        ]
    })
    .await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    let hold = CancellationToken::new();
    *rig.workspace.hold.lock().unwrap() = Some(hold.clone());
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":false})));
    let decide = async {
        eventually("both decisions", || rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Permission(_))).count() == 2).await;
        rig.call(call::STOP_HELPER, json!({"sessionId":"chat","id":"c2"})).await.unwrap();
        eventually("one cancelled call", || rig.workspace.events("tool.execution_complete").len() == 1).await;
        hold.cancel();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), decide) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "Both closed.");
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. })));
    let requests = replay.requests();
    let ids: Vec<_> = requests[1]["input"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|entry| entry["type"] == "function_call_output")
        .map(|entry| entry["call_id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["c1", "c2"]);
}

#[tokio::test]
async fn stopping_a_shell_call_at_permission_leaves_the_turn_running() {
    let replay = Replay::start(|step, _| if step == 1 { tool("shell", json!({"command":"echo test"})) } else { answer("Call ", "stopped.") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    *rig.workspace.hold.lock().unwrap() = Some(CancellationToken::new());
    let stop = async {
        eventually("awaiting approval", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(_)))).await;
        let available = rig.call(call::CAN_STOP, json!({"sessionId":"chat","ids":["c1","unknown"]})).await.unwrap();
        assert_eq!(available, json!(["c1"]));
        rig.call(call::STOP_HELPER, json!({"sessionId":"chat","id":"c1"})).await.unwrap();
    };
    let (sent, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), stop) }).await.unwrap();
    assert_eq!(sent.unwrap().text, "Call stopped.");
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["success"], false);
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. })));
    assert_eq!(replay.requests().len(), 2);
}

#[tokio::test]
async fn steering_reaches_the_next_generation_once_and_late_messages_stay_queued() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Done", ".") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let save = CancellationToken::new();
    *rig.workspace.hold_started.lock().unwrap() = Some(save.clone());
    let message = json!({"sessionId":"chat","message":{"prompt":"Also check the shape."}});
    let add = async {
        eventually("tool awaiting receipt", || rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Started { .. }))).await;
        assert_eq!(rig.call(call::STEER, message.clone()).await.unwrap(), true);
        save.cancel();
    };
    let (result, ()) = timeout(Duration::from_secs(10), async { tokio::join!(rig.send("chat", "t1", "Check."), add) }).await.unwrap();
    assert_eq!(result.unwrap().text, "Done.");
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    assert_eq!(requests[1]["input"].to_string().matches("Also check the shape.").count(), 1);
    assert_eq!(rig.call(call::STEER, message).await.unwrap(), false);
}

#[tokio::test]
async fn background_naming_is_stateless_and_exposes_no_tools() {
    let replay = Replay::start(|_, _| answer("Bounds ", "test")).await;
    let rig = &replay.rig;
    let mut spec = rig.spec("title");
    spec.temporary = true;
    spec.sources_only = true;
    spec.unattended = true;
    spec.has_replies = true;
    *rig.workspace.history.lock().unwrap() = vec![json!({"role":"assistant","text":"other conversation"})];
    rig.open_spec(spec).await;
    assert_eq!(rig.send("title", "t1", "Name this").await.unwrap().text, "Bounds test");
    let requests = replay.requests();
    assert_eq!(requests.len(), 1);
    assert_eq!(requests[0]["tools"], json!([]));
    assert_eq!(requests[0]["input"].as_array().unwrap().len(), 1);
    assert!(!requests[0].to_string().contains("other conversation"));
}

#[tokio::test]
async fn goals_are_verified_but_unverified_shared_history_never_reaches_a_model() {
    let replay = Replay::start(|n, _| match n {
        1 => answer("Partial", " answer"),
        2 => answer(r#"{"status":"continue","#, r#""reason":"Check the result"}"#),
        3 => answer("Verified", " answer"),
        4 => answer(r#"{"status":"complete","#, r#""reason":"Checked"}"#),
        _ => panic!("unexpected extra sampling step"),
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    rig.call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"prompt":"Try.","goal":{"objective":"Go"}}})).await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[1]["tools"], json!([]));
    assert_eq!(requests[3]["tools"], json!([]));
    assert!(requests[2]["input"].to_string().contains("Check the result"));
    let mut spec = replay.spec();
    spec.session_id = "shared".into();
    spec.more.insert("sharedChat".into(), json!(true));
    rig.open_spec(spec).await;
    rig.send("shared", "t2", "Private").await.expect_err("shared chat");
    assert_eq!(replay.requests().len(), 4);
}

#[tokio::test]
async fn a_rewritten_prompt_never_reappears_from_the_original_history() {
    let replay = Replay::start(|_, _| answer("Seen", ".")).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.established = true;
    spec.has_replies = true;
    spec.plugin_hooks = vec!["onUserPromptSubmitted".into()];
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|_| json!({"modifiedPrompt":"Safe text"})));
    *rig.workspace.history.lock().unwrap() = vec![json!({"runId":"r1","role":"user","text":"private draft"})];
    rig.open_spec(spec).await;
    rig.send("chat", "t1", "private draft").await.unwrap();
    rig.workspace
        .history
        .lock()
        .unwrap()
        .extend([json!({"runId":"r1","role":"assistant","text":"Seen."}), json!({"runId":"r2","role":"user","text":"new draft"})]);
    rig.send("chat", "t2", "new draft").await.unwrap();
    let requests = replay.requests();
    assert_eq!(requests.len(), 2);
    for request in &requests {
        assert!(!request.to_string().contains("draft"));
        assert!(request.to_string().contains("Safe text"));
    }
    assert!(requests[1].to_string().contains("Seen."));
}

#[tokio::test]
async fn a_plugin_can_require_approval_even_in_an_approve_all_chat() {
    let replay = Replay::start(|step, body| if step == 1 { probe(body) } else { answer("Not ", "allowed.") }).await;
    let rig = &replay.rig;
    let mut spec = replay.spec();
    spec.plugin_hooks = vec!["onPreToolUse".into()];
    *rig.workspace.on_hook.lock().unwrap() = Some(Box::new(|_| json!({"permissionDecision":"ask"})));
    *rig.workspace.on_permission.lock().unwrap() = Some(Box::new(|_| json!({"allow":false})));
    rig.open_spec(spec).await;
    rig.send("chat", "t1", "Try.").await.unwrap();
    assert!(rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Permission(p) if p["managed"] == true && p["kind"] == "hook")));
    assert!(!rig.workspace.log().iter().any(|entry| matches!(entry, Seen::Tool { .. })));
    assert_eq!(replay.requests().len(), 2);
}

#[path = "native/shared.rs"]
mod shared;

#[path = "native/compaction.rs"]
mod compaction;

#[path = "native/mcp.rs"]
mod mcp;

#[cfg(unix)]
#[path = "native/background.rs"]
mod background;

#[path = "native/reuse.rs"]
mod reuse;

#[path = "native/code_mode.rs"]
mod code_mode;

#[tokio::test]
async fn native_output_items_keep_their_phase_and_segment_identity_through_a_snapshot() {
    let replay = Replay::start(|_, _| {
        let progress = json!({"type":"message","id":"p","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]});
        let final_item = json!({"type":"message","id":"f","role":"assistant","phase":"final_answer","content":[{"type":"output_text","text":"Yes."}]});
        vec![
            json!({"type":"response.output_text.delta","output_index":0,"delta":"Check"}),
            json!({"type":"response.output_item.done","output_index":0,"item":progress}),
            json!({"type":"response.completed","response":{"status":"completed","output":[progress,final_item]}}),
        ]
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    assert_eq!(rig.send("chat", "t1", "Check.").await.unwrap().text, "Checking.\n\nYes.");
    let phases = rig.workspace.events("assistant.message_phase");
    assert_eq!(phases.iter().map(|e| e.data["phase"].as_str().unwrap()).collect::<Vec<_>>(), ["commentary", "final_answer"]);
    assert_ne!(phases[0].data["messageId"], phases[1].data["messageId"]);
    for (phase, expected) in phases.iter().zip(["Checking.", "Yes."]) {
        let words: String = rig
            .workspace
            .events("assistant.message_delta")
            .iter()
            .filter(|e| e.data["messageId"] == phase.data["messageId"])
            .filter_map(|e| e.data["deltaContent"].as_str())
            .collect();
        assert_eq!(words, expected);
    }
}

fn measured(rig: &Rig) -> Value {
    let blocks = rig.workspace.events("turn.timing").into_iter().filter_map(|e| e.data.get("attempts").cloned()).collect::<Vec<_>>();
    assert_eq!(blocks.len(), 1);
    blocks.into_iter().next().unwrap()
}

#[tokio::test]
async fn rejected_and_interrupted_streams_keep_their_known_charges_once() {
    for cut in [false, true] {
        let replay = Replay::start(move |n, _| {
            if n > 1 {
                return answer("Good", " answer");
            }
            let mut first = json!({"type":"response.failed","response":{"status":"failed","error":{"code":"server_error","message":"private error"},
                "model":"m1","usage":{"input_tokens":15,"output_tokens":3,"input_tokens_details":{"cached_tokens":4},"cache_creation_input_tokens":7}}});
            if cut {
                first["type"] = "response.in_progress".into();
                first["response"].as_object_mut().unwrap().shift_remove("error");
                first["response"]["status"] = "in_progress".into();
                vec![first, answer("Half", " a reply").remove(0)]
            } else {
                vec![first]
            }
        })
        .await;
        let rig = &replay.rig;
        rig.open_spec(replay.spec()).await;
        let result = rig
            .call(call::SEND, json!({"sessionId":"chat","turn":"t1","message":{"measureOutcomes":true,"prompt":"private prompt","instructionRevision":2}}))
            .await;
        assert_eq!(result.is_err(), cut);
        let trace = measured(rig);
        assert_eq!(trace["attempts"], if cut { 1 } else { 2 });
        assert_eq!(trace["accepted"], if cut { 0 } else { 1 });
        assert_eq!(trace["rows"][0]["revision"], 2);
        for key in ["queueUs", "routeUs", "promptUs", "historyUs", "restoreUs"] {
            assert!(trace["setup"][key].as_u64().is_some(), "{key}");
        }
        assert_eq!(trace["rows"][0]["tokens"], json!({"fresh":11,"read":4,"write":7,"output":3}));
        assert!(!trace.to_string().contains("private"));
        let events = rig.workspace.events("assistant.usage");
        assert_eq!(events.len(), 1);
        let charged = &events[0].data;
        assert_eq!(charged["requests"].as_array().unwrap().len(), if cut { 1 } else { 2 });
        assert_eq!(charged["inputTokens"], if cut { 11 } else { 23 });
        assert_eq!(charged["cacheWriteTokens"], 7);
        assert_eq!(charged["outputTokens"], if cut { 3 } else { 7 });
    }
}

#[tokio::test]
async fn diagnostics_stay_local_and_off_by_default() {
    let replay = Replay::start(|_, _| answer("Done", ".")).await;
    replay.rig.open_spec(replay.spec()).await;
    replay.rig.send("chat", "t1", "private prompt").await.unwrap();
    assert!(replay.rig.workspace.events("turn.timing").iter().all(|e| e.data.get("attempts").is_none()));
    assert!(!replay.requests()[0].to_string().contains("measureOutcomes"));
}

#[tokio::test]
#[ignore = "developer benchmark, run separately without concurrent builds"]
async fn paired_local_measurement_overhead() {
    use std::time::Instant;
    let replay = Replay::start(|step, body| if step % 2 == 1 { probe(body) } else { answer("Verified", ".") }).await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    let mut samples = [Vec::new(), Vec::new()];
    let mut rows = Vec::new();
    // Alternate order and warm both paths identically. Subtract no estimate
    // of networking time. Every sample includes the same loopback server.
    for i in 0..110 {
        let mut pair = [0u128; 2];
        for j in 0..2 {
            let arm = (i + j) % 2;
            let before = Instant::now();
            let sent = rig
                .call(call::SEND, json!({"sessionId":"chat","turn":format!("t{i}-{j}"),"message":{"prompt":"Check.","measureOutcomes":arm==1}}))
                .await
                .unwrap();
            pair[arm] = before.elapsed().as_micros();
            assert_eq!(sent["text"], "Verified.");
            if i >= 10 {
                samples[arm].push(pair[arm]);
            }
        }
        if i >= 10 {
            rows.push(pair);
        }
    }
    assert_eq!(rig.workspace.log().iter().filter(|entry| matches!(entry, Seen::Tool { .. })).count(), 220);
    assert_eq!(replay.requests().len(), 440);
    assert_eq!(rig.workspace.events("turn.timing").iter().filter(|e| e.data.get("attempts").is_some()).count(), 110);
    for s in &mut samples {
        s.sort_unstable();
    }
    let median = |i: usize| (samples[i][49] + samples[i][50]) as f64 / 2.0;
    println!("{}", json!({"label":"loopback","disabledUs":median(0),"enabledUs":median(1),"change":median(1)/median(0)-1.0,"pairs":rows}));
}

#[path = "native/revisions.rs"]
mod revisions;

#[tokio::test]
async fn native_discovery_uses_the_bound_handler_not_the_provider_prefix() {
    for method in ["tool_search", "tool_get", "mail_tool_search"] {
        let replay = Replay::start(move |step, body| {
            if step == 1 {
                let name =
                    body["tools"].as_array().unwrap().iter().find_map(|card| card["name"].as_str().filter(|n| n.ends_with(&format!("_{method}")))).unwrap();
                tool(name, json!({}))
            } else {
                answer("Found", ".")
            }
        })
        .await;
        let rig = &replay.rig;
        let mut spec = replay.spec();
        spec.tools.push(ToolCard {
            name: method.into(),
            description: "One fixture".into(),
            parameters: json!({"type":"object","properties":{}}),
            ..Default::default()
        });
        rig.open_spec(spec).await;
        rig.call(call::SEND, json!({"sessionId":"chat","turn":"once","message":{"prompt":"Look","measureOutcomes":true}})).await.unwrap();
        let rows = measured(rig);
        assert_eq!(rows["rows"][0]["purpose"], if method == "mail_tool_search" { "decision" } else { "discovery" });
        assert_eq!(rows["rows"][1]["purpose"], "synthesis");
    }
}

#[tokio::test]
async fn an_unmarked_item_ends_before_a_differently_tagged_next_item() {
    let replay = Replay::start(|_, _| {
        let plain = json!({"type":"message","id":"a","role":"assistant","content":[{"type":"output_text","text":"Plan."}]});
        let progress = json!({"type":"message","id":"b","role":"assistant","phase":"commentary","content":[{"type":"output_text","text":"Checking."}]});
        let note = json!({"type":"message","id":"c","role":"assistant","content":[{"type":"output_text","text":"Cost."}]});
        vec![
            json!({"type":"response.output_item.done","output_index":0,"item":plain}),
            json!({"type":"response.completed","response":{"status":"completed","output":[plain,progress,note]}}),
        ]
    })
    .await;
    let rig = &replay.rig;
    rig.open_spec(replay.spec()).await;
    assert_eq!(rig.send("chat", "t1", "Write the plan.").await.unwrap().text, "Plan.\n\nChecking.\n\nCost.");
    let ends = rig.workspace.events("assistant.message_boundary");
    let tags = rig.workspace.events("assistant.message_phase");
    assert_eq!(ends.len(), 1);
    assert_eq!(tags.len(), 1);
    assert_eq!(tags[0].data["phase"], "commentary");
    assert_ne!(ends[0].data["messageId"], tags[0].data["messageId"]);
    for (event, expected) in [(&ends[0], "Plan."), (&tags[0], "Checking.")] {
        let words: String = rig
            .workspace
            .events("assistant.message_delta")
            .iter()
            .filter(|e| e.data["messageId"] == event.data["messageId"])
            .filter_map(|e| e.data["deltaContent"].as_str())
            .collect();
        assert_eq!(words, expected);
    }
}
