//! The harness against a scripted engine: a turn from open to reply, with what the workspace sees.

mod support;

use bk_next::workspace::testing::Seen;
use bk_proto::session::call;
use serde_json::json;
use support::*;

#[tokio::test]
async fn a_message_is_answered_with_streamed_text_and_usage() {
    let rig = Rig::new().await;
    rig.open("chat-1").await;
    rig.fake.script(reply("Hello there."));
    let sent = rig.send("chat-1", "turn-1", "hi").await.expect("a reply");
    assert_eq!(sent.text, "Hello there.");
    let kinds = rig.workspace.kinds();
    assert!(kinds.contains(&"assistant.message_delta".to_owned()), "{kinds:?}");
    assert!(kinds.contains(&"assistant.usage".to_owned()), "{kinds:?}");
    let deltas: String = rig.workspace.events("assistant.message_delta").iter().filter_map(|told| told.data["deltaContent"].as_str()).collect();
    assert_eq!(deltas, "Hello there.");
    let prompts = rig.fake.requests_to("POST", "/prompt");
    assert_eq!(prompts.len(), 1);
    assert!(prompts[0].body["text"].as_str().unwrap_or_default().contains("hi"));
    rig.call(call::CLOSE, json!({"sessionId": "chat-1"})).await.expect("closed");
}

#[tokio::test]
async fn a_quiet_turn_is_not_ended_for_being_quiet() {
    let rig = Rig::new().await;
    rig.open("chat-2").await;
    let mut steps = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({})), Step::Gate("go")];
    steps.extend(text("Late."));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script(steps);
    let host = rig.host.clone();
    let sending = tokio::spawn(async move {
        bk_next::dispatch(
            &host,
            call::SEND,
            json!({"sessionId": "chat-2", "turn": "t", "message": {"prompt": "wait"}}),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
    });
    tokio::time::sleep(std::time::Duration::from_millis(700)).await;
    assert!(!sending.is_finished(), "the turn ended while the engine was quiet");
    rig.fake.open_gate("go");
    let answer = sending.await.expect("joined").expect("a reply");
    assert_eq!(answer["text"], "Late.");
}

fn after_reply(steps: Vec<Step>) -> Vec<Step> {
    let mut all = vec![Step::Sleep(30), Step::Delivered, Step::Event("session.execution.started", json!({}))];
    all.extend(steps);
    all
}

fn spawn_send(rig: &Rig, id: &'static str, prompt: &'static str) -> tokio::task::JoinHandle<bk_next::failure::Outcome<serde_json::Value>> {
    let host = rig.host.clone();
    tokio::spawn(async move {
        bk_next::dispatch(&host, call::SEND, json!({"sessionId": id, "turn": "t1", "message": {"prompt": prompt}}), tokio_util::sync::CancellationToken::new())
            .await
    })
}

#[tokio::test]
async fn stop_ends_the_turn_and_interrupts_the_engine() {
    let rig = Rig::new().await;
    rig.open("chat-3").await;
    rig.fake.script(after_reply(vec![Step::Gate("never")]));
    let sending = spawn_send(&rig, "chat-3", "go on");
    eventually("the message went out", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    rig.call(call::ABORT, json!({"sessionId": "chat-3"})).await.expect("aborted");
    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined");
    // The JavaScript host resolves a stopped turn with what it said so far; the person asked for the stop.
    assert_eq!(ended.expect("a stopped turn is not a failure")["text"], "");
    assert!(!rig.fake.requests_to("POST", "/interrupt").is_empty());
}

#[tokio::test]
async fn an_engine_that_is_gone_ends_the_turn_with_its_sentence() {
    let rig = Rig::new().await;
    rig.open("chat-4").await;
    rig.fake.script(after_reply(vec![Step::Gate("never")]));
    let sending = spawn_send(&rig, "chat-4", "hello");
    eventually("the message went out", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    rig.crash();
    let ended = tokio::time::timeout(std::time::Duration::from_secs(8), sending).await.expect("ended in time").expect("joined");
    let failure = ended.expect_err("a gone engine is an error");
    assert!(failure.message.contains("The Botkins harness"), "{failure:?}");
    assert!(!failure.message.to_lowercase().contains("opencode"));
}

#[tokio::test]
async fn a_permission_is_asked_once_and_answered_to_the_engine() {
    let rig = Rig::with(|_| {}).await;
    let mut spec = rig.spec("chat-5");
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    rig.fake.script(after_reply({
        let mut steps = vec![Step::Event("permission.asked", json!({"id": "perm_1", "action": "shell", "resources": ["ls -la"]})), Step::Sleep(300)];
        steps.extend(text("Listed."));
        steps.push(Step::Event("session.execution.succeeded", json!({})));
        steps
    }));
    let sent = rig.send("chat-5", "t5", "list").await.expect("a reply");
    assert_eq!(sent.text, "Listed.");
    let asked: Vec<_> = rig.workspace.log().into_iter().filter(|seen| matches!(seen, bk_next::workspace::testing::Seen::Permission(_))).collect();
    assert_eq!(asked.len(), 1, "{asked:?}");
    let replies = rig.fake.requests_to("POST", "/permission/perm_1/reply");
    assert_eq!(replies.len(), 1);
    assert_eq!(replies[0].body["decision"], "once");
}

/// What the engine runs itself waits for its start to be saved, also where nobody is asked.
#[tokio::test]
async fn a_call_acts_only_once_its_start_is_saved() {
    use bk_next::workspace::testing::Seen;
    let rig = Rig::new().await;
    let mut spec = rig.spec("chat-5b");
    spec.approval = "all".into();
    rig.open_spec(spec).await;
    let saved = tokio_util::sync::CancellationToken::new();
    *rig.workspace.hold_started.lock().expect("lock") = Some(saved.clone());
    let source = |id: &str| json!({"type": "tool", "id": id});
    rig.fake.script(after_reply(vec![
        Step::Event("session.tool.input.started", json!({"id": "c1", "name": "shell"})),
        Step::Event("session.tool.called", json!({"id": "c1", "name": "shell", "input": {"command": "send one"}})),
        Step::Event("permission.asked", json!({"id": "perm_1", "action": "shell", "resources": ["send one"], "source": source("c1")})),
        Step::Gate("two"),
        Step::Event("permission.asked", json!({"id": "perm_2", "action": "shell", "resources": ["send two"], "source": source("c2")})),
        Step::Gate("never"),
    ]));
    let sending = spawn_send(&rig, "chat-5b", "send them");
    let started = |rig: &Rig| rig.workspace.log().into_iter().filter(|seen| matches!(seen, Seen::Started { .. })).count();
    eventually("the call is about to act", || started(&rig) == 1).await;
    assert!(rig.workspace.log().iter().any(|seen| matches!(seen, Seen::Started { call, name } if call == "c1" && name == "shell")));
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    assert!(rig.fake.requests_to("POST", "/permission/perm_1/reply").is_empty(), "it was let through before its start was saved");
    saved.cancel();
    eventually("the engine is told", || !rig.fake.requests_to("POST", "/permission/perm_1/reply").is_empty()).await;
    assert_eq!(rig.fake.requests_to("POST", "/permission/perm_1/reply")[0].body["decision"], "once");
    // A workspace that is gone would never know of it.
    *rig.workspace.hold_started.lock().expect("lock") = None;
    *rig.workspace.gone.lock().expect("lock") = true;
    rig.fake.open_gate("two");
    eventually("the engine is told", || !rig.fake.requests_to("POST", "/permission/perm_2/reply").is_empty()).await;
    assert_eq!(rig.fake.requests_to("POST", "/permission/perm_2/reply")[0].body["decision"], "reject");
    assert!(!rig.workspace.log().iter().any(|seen| matches!(seen, Seen::Permission(_))), "nobody is asked where everything is allowed");
    rig.call(call::ABORT, json!({"sessionId": "chat-5b"})).await.expect("aborted");
    let _ = sending.await;
}

#[tokio::test]
async fn a_refused_permission_is_rejected() {
    let rig = Rig::new().await;
    let mut spec = rig.spec("chat-6");
    spec.approval = "ask".into();
    rig.open_spec(spec).await;
    *rig.workspace.on_permission.lock().expect("lock") = Some(Box::new(|_| json!({"allow": false})));
    rig.fake.script(after_reply({
        let mut steps = vec![Step::Event("permission.asked", json!({"id": "perm_2", "action": "edit", "resources": ["a.txt"]})), Step::Sleep(300)];
        steps.extend(text("Done."));
        steps.push(Step::Event("session.execution.succeeded", json!({})));
        steps
    }));
    rig.send("chat-6", "t6", "edit it").await.expect("a reply");
    let replies = rig.fake.requests_to("POST", "/permission/perm_2/reply");
    assert_eq!(replies[0].body["decision"], "reject");
}

#[tokio::test]
async fn tool_calls_are_told_to_the_workspace_in_order() {
    let rig = Rig::new().await;
    rig.open("chat-7").await;
    let mut steps = vec![
        Step::Event("session.tool.input.started", json!({"id": "c1", "name": "shell"})),
        Step::Event("session.tool.called", json!({"id": "c1", "name": "shell", "input": {"command": "ls"}})),
        Step::Event("session.tool.success", json!({"id": "c1", "content": [{"type": "text", "text": "a b"}]})),
    ];
    steps.extend(text("Two files."));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script(after_reply(steps));
    rig.send("chat-7", "t7", "ls").await.expect("a reply");
    let kinds = rig.workspace.kinds();
    let start = kinds.iter().position(|kind| kind == "tool.execution_start").expect("a start");
    let done = kinds.iter().position(|kind| kind == "tool.execution_complete").expect("a completion");
    assert!(start < done);
    let started = &rig.workspace.events("tool.execution_start")[0];
    assert_eq!(started.data["toolName"], "shell");
    assert_eq!(started.data["arguments"]["command"], "ls");
    assert_eq!(rig.workspace.events("tool.execution_complete")[0].data["result"]["content"], "a b");
}

#[tokio::test]
async fn a_secret_split_across_deltas_is_never_shown() {
    let rig = Rig::new().await;
    rig.call(call::SECRETS, json!({"texts": ["sk-live-abcdef123456"]})).await.expect("set");
    rig.open("chat-8").await;
    let mut steps = vec![Step::Event("session.text.started", json!({}))];
    for part in ["The key is sk-live-", "abcdef", "123456 ok"] {
        steps.push(Step::Event("session.text.delta", json!({"delta": part})));
        steps.push(Step::Sleep(20));
    }
    steps.push(Step::Event("session.text.ended", json!({"text": "The key is sk-live-abcdef123456 ok"})));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script(after_reply(steps));
    let sent = rig.send("chat-8", "t8", "what is the key").await.expect("a reply");
    assert!(!sent.text.contains("abcdef123456"), "{}", sent.text);
    let shown: String = rig.workspace.events("assistant.message_delta").iter().filter_map(|told| told.data["deltaContent"].as_str()).collect();
    assert!(!shown.contains("abcdef123456") && !shown.contains("sk-live-abcdef"), "{shown}");
    assert!(shown.ends_with("ok"), "{shown}");
}

#[tokio::test]
async fn a_steer_is_delivered_and_its_answer_ends_the_turn() {
    let rig = Rig::new().await;
    rig.open("chat-9").await;
    rig.fake.script(after_reply(vec![Step::Gate("never")]));
    rig.fake.on_interrupt(vec![]);
    let mut steered = vec![Step::Sleep(50), Step::Delivered];
    steered.extend(text("Steered."));
    steered.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.on_steer(steered);
    let sending = spawn_send(&rig, "chat-9", "start");
    eventually("the message went out", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    let taken = rig.call(call::STEER, json!({"sessionId": "chat-9", "message": {"prompt": "do this instead"}})).await.expect("steered");
    assert_eq!(taken, json!(true));
    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert_eq!(ended["text"], "Steered.");
    let prompts = rig.fake.requests_to("POST", "/prompt");
    assert_eq!(prompts.len(), 2);
    assert_eq!(prompts[1].body["delivery"], "steer");
    assert!(prompts[1].body["text"].as_str().unwrap_or_default().contains("do this instead"));
}

/// What the workspace was told of the bot's words, and where the model got a message that was added.
fn told_of_the_reply(rig: &Rig) -> Vec<String> {
    let told = rig.workspace.log().into_iter().filter_map(|seen| if let Seen::Event(told) = seen { Some(told) } else { None });
    let mut parts: Vec<String> = vec![String::new()];
    for told in told {
        match (told.kind.as_str(), told.data["delivery"].as_str()) {
            ("assistant.message_delta", _) => parts.last_mut().expect("a part").push_str(told.data["deltaContent"].as_str().unwrap_or_default()),
            ("user.message", Some("steering")) => {
                parts.push(format!("cut off: {}", told.data["interrupted"]));
                parts.push(String::new());
            }
            _ => {}
        }
    }
    parts
}

/// The engine answers the interruption first. The last words of the old reply come after that, and then the new one.
#[tokio::test]
async fn the_workspace_is_told_where_a_steer_ends_the_reply_before_it() {
    let rig = Rig::new().await;
    rig.open("chat-9").await;
    let says = |text: &'static str| Step::Event("session.text.delta", json!({"delta": text}));
    let mut steps = vec![Step::Event("session.text.started", json!({})), says("Considering ")];
    rig.fake.script(after_reply({
        steps.push(Step::Gate("never"));
        steps
    }));
    rig.gateway.asking.store(true, std::sync::atomic::Ordering::SeqCst);
    rig.fake.on_interrupt(vec![
        Step::Sleep(100),
        says("red "),
        Step::Event("session.text.ended", json!({"text": "Considering red or"})),
        Step::Event("session.step.failed", json!({"error": {"type": "aborted", "message": "Step interrupted"}})),
        Step::Event("session.execution.interrupted", json!({"reason": "user"})),
        Step::Event("session.execution.started", json!({})),
        Step::Event("session.inbox.delivered", json!({"inboxID": "ibx_3"})),
        Step::Event("session.text.started", json!({})),
        says("Green."),
        Step::Event("session.text.ended", json!({"text": "Green."})),
        Step::Event("session.execution.succeeded", json!({})),
    ]);
    let sending = spawn_send(&rig, "chat-9", "start");
    eventually("the reply has begun", || !rig.workspace.events("assistant.message_delta").is_empty()).await;
    let taken = rig.call(call::STEER, json!({"sessionId": "chat-9", "message": {"prompt": "do this instead"}})).await.expect("steered");
    assert_eq!(taken, json!(true));
    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert_eq!(ended["text"], "Green.");
    assert_eq!(told_of_the_reply(&rig), ["Considering red or", "cut off: true", "Green."]);
    let added: Vec<_> = rig.workspace.events("user.message").iter().map(|told| (told.id.clone(), told.data.clone())).collect();
    assert_eq!(added[0], (Some("ibx_2".to_owned()), json!({})), "the turn's own message");
    assert_eq!(added[1].0.as_deref(), Some("ibx_3"));
}

/// Where nothing could be cut off, the reply goes on to its end, and the answer to the steer comes behind it.
#[tokio::test]
async fn a_steer_that_ends_no_reply_says_so() {
    let rig = Rig::new().await;
    rig.open("chat-9").await;
    let mut steps = text("The old one.");
    steps.push(Step::Gate("never"));
    rig.fake.script(after_reply(steps));
    let mut steered = vec![Step::Sleep(50), Step::Delivered];
    steered.extend(text("The new one."));
    steered.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.on_steer(steered);
    let sending = spawn_send(&rig, "chat-9", "start");
    eventually("the reply is there", || !rig.workspace.events("assistant.message_delta").is_empty()).await;
    rig.call(call::STEER, json!({"sessionId": "chat-9", "message": {"prompt": "and this"}})).await.expect("steered");
    tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert!(rig.fake.requests_to("POST", "/interrupt").is_empty());
    assert_eq!(told_of_the_reply(&rig), ["The old one.", "cut off: false", "\n\nThe new one."]);
}

/// What the engine keeps of a session: `busy` is its last start and `idle` its last end. A steer's
/// own interruption leaves an idle time, and the session goes on at once.
#[tokio::test]
async fn an_idle_time_from_before_the_session_went_on_does_not_end_the_turn() {
    let rig = Rig::new().await;
    rig.open("chat-13").await;
    let mut steps = text("Running the tests.");
    steps.push(Step::Gate("never"));
    rig.fake.script(after_reply(steps));
    let sending = spawn_send(&rig, "chat-13", "run the tests");
    eventually("it began to write", || !rig.workspace.events("assistant.message_delta").is_empty()).await;
    let path = "/api/session/ses_1";
    let now = bk_base::now_ms();
    let says = |text: &str, at: i64, status: Option<&str>| {
        let tool = status.map(|status| json!({"type": "tool", "id": "t", "name": "shell", "state": {"status": status}}));
        let content: Vec<_> = std::iter::once(json!({"type": "text", "text": text})).chain(tool).collect();
        json!({"type": "assistant", "time": {"created": now + at}, "content": content})
    };
    // Drops the events, and waits until the harness has looked at the session again.
    let look = async |time: serde_json::Value, outcome: &str, messages: serde_json::Value| {
        rig.fake.answer(path, json!({"data": {"id": "ses_1", "time": time, "outcome": outcome}}));
        rig.fake.answer(&format!("{path}/message"), json!({"data": messages}));
        let before = rig.fake.requests_to("GET", path).len();
        rig.fake.hang_up();
        eventually("it looked again", || rig.fake.requests_to("GET", path).len() > before).await;
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
    };
    // Steered, and busy again at once with a tool that says nothing.
    look(json!({"idle": now + 50, "busy": now + 56}), "interrupted", json!([says("Running the tests.", 60, Some("running"))])).await;
    assert!(!sending.is_finished(), "the steer's own idle time ended the turn");
    // Busy with no tool: the model is thinking.
    look(json!({"idle": now + 50, "busy": now + 56}), "interrupted", json!([says("Running the tests.", 60, None)])).await;
    assert!(!sending.is_finished(), "a model that thinks ended the turn");
    // What failed before the session went on is not this turn's failure.
    look(json!({"idle": now + 50, "busy": now + 56}), "failed", json!([says("Trying again.", 60, None)])).await;
    assert!(!sending.is_finished(), "an older failure ended the turn");
    // An engine that doesn't say when it was last busy still shows the tool it is running.
    look(json!({"idle": now + 50}), "interrupted", json!([says("Running the tests.", 60, Some("running"))])).await;
    assert!(!sending.is_finished(), "the turn ended while its tool ran");
    // It really ends, and that event is lost.
    look(json!({"busy": now + 56, "idle": now + 200}), "succeeded", json!([says("All passed.", 190, Some("completed"))])).await;
    let ended = tokio::time::timeout(std::time::Duration::from_secs(5), sending).await.expect("ended in time").expect("joined").expect("a reply");
    assert!(ended["text"].as_str().is_some_and(|text| text.ends_with("All passed.")), "{ended}");
}

#[tokio::test]
async fn a_steer_that_comes_after_the_turn_is_not_taken() {
    let rig = Rig::new().await;
    rig.open("chat-10").await;
    rig.fake.script(reply("Done."));
    rig.send("chat-10", "t10", "hi").await.expect("a reply");
    let taken = rig.call(call::STEER, json!({"sessionId": "chat-10", "message": {"prompt": "too late"}})).await.expect("answered");
    assert_eq!(taken, json!(false));
}

#[tokio::test]
async fn a_session_is_kept_warm_and_used_again_without_a_new_engine_session() {
    let rig = Rig::new().await;
    rig.open("chat-11").await;
    rig.fake.script(reply("First."));
    rig.send("chat-11", "a", "one").await.expect("a reply");
    rig.call(call::CLOSE, json!({"sessionId": "chat-11"})).await.expect("closed");
    rig.open("chat-11").await;
    rig.fake.script(reply("Second."));
    let sent = rig.send("chat-11", "b", "two").await.expect("a reply");
    assert_eq!(sent.text, "Second.");
    assert_eq!(rig.fake.requests_to("POST", "/api/session").len(), 1, "{:?}", rig.fake.requests());
    assert_eq!(rig.fake.requests_to("POST", "/prompt").len(), 2);
}

/// A plan's models are on connections with names of their own, such as `botkins-copilot-claude`. The engine knows no other.
#[tokio::test]
async fn a_chat_that_goes_on_names_its_model_as_the_engine_knows_it() {
    let rig = Rig::new().await;
    rig.gateway.connections.lock().unwrap()[0].name = "botkins-copilot-claude".into();
    rig.gateway.named.lock().unwrap().insert("copilot".into(), "botkins-copilot-claude".into());
    let spec = || {
        let mut spec = rig.spec("chat-14");
        spec.model = json!({"model": "m1", "provider": "copilot", "source": "copilot"}).as_object().unwrap().clone();
        spec
    };
    rig.open_spec(spec()).await;
    rig.fake.script(reply("First."));
    rig.send("chat-14", "a", "one").await.expect("a reply");
    rig.call(call::CLOSE, json!({"sessionId": "chat-14"})).await.expect("closed");
    // The same chat a moment later, in the engine session it still has.
    rig.open_spec(spec()).await;
    rig.fake.script(reply("Second."));
    rig.send("chat-14", "b", "two").await.expect("a reply");
    assert_eq!(rig.fake.requests_to("POST", "/api/session").len(), 1);
    let named: Vec<_> = rig.fake.requests().into_iter().filter_map(|request| request.body.pointer("/model/providerID").cloned()).collect();
    assert!(!named.is_empty() && named.iter().all(|name| name == "botkins-copilot-claude"), "{named:?}");
}

#[tokio::test]
async fn the_reference_to_the_engines_session_is_kept_on_disk_in_the_javascript_format() {
    let rig = Rig::new().await;
    rig.open("chat-12").await;
    rig.fake.script(reply("ok"));
    rig.send("chat-12", "t", "hi").await.expect("a reply");
    let file = rig.data_path().join("botkins-harness");
    let found: Vec<_> = walk(&file).into_iter().filter(|path| path.file_name().is_some_and(|name| name == "sessions.json")).collect();
    assert_eq!(found.len(), 1, "{found:?}");
    let record: serde_json::Value = serde_json::from_str(&std::fs::read_to_string(&found[0]).expect("a file")).expect("json");
    assert_eq!(record["chat-12"]["ref"], "ses_1", "{record}");
}

fn walk(dir: &std::path::Path) -> Vec<std::path::PathBuf> {
    let mut out = Vec::new();
    if let Ok(entries) = std::fs::read_dir(dir) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_dir() {
                out.extend(walk(&path));
            } else {
                out.push(path);
            }
        }
    }
    out
}

#[tokio::test]
async fn the_gateways_result_filter_cuts_reads_and_hides_secrets() {
    let rig = Rig::new().await;
    rig.call(call::SECRETS, json!({"texts": ["hunter2-hunter2"]})).await.expect("set");
    rig.open("chat-13").await;
    rig.fake.script(reply("ok"));
    rig.send("chat-13", "t", "hi").await.expect("a reply");
    let bridge = rig.host.session("chat-13").expect("a session").bridge.clone();
    let filter = rig.host.registries.filter(&bridge).expect("a filter is registered under the bridge name");
    let lines: Vec<String> = (1..=900).map(|line| format!("{line}: password is hunter2-hunter2 {line}")).collect();
    let text = format!("Read file /a.txt, lines 1-900\n{}", lines.join("\n"));
    let call = bk_next::registry::ResultCall { id: Some("c1".into()), text, last: true, call: Some(("read".into(), json!({}))) };
    let out = filter(call.clone()).await.expect("filtered");
    assert!(out.contains("[Output truncated. Continue reading with offset: 501."), "{}", &out[out.len() - 200..]);
    assert!(!out.contains("hunter2-hunter2"));
    // The same result again is answered the same.
    assert_eq!(filter(call).await.expect("filtered"), out);
}

#[tokio::test]
async fn the_execute_tool_runs_a_program_that_calls_the_chats_tools_through_the_workspace() {
    let rig = Rig::new().await;
    let mut spec = rig.spec("chat-14");
    spec.code_mode = true;
    spec.tools = serde_json::from_value(json!([
        {"name": "read_note", "description": "Read a note", "parameters": {"type": "object", "properties": {"title": {"type": "string"}}, "required": ["title"]}, "readOnly": true, "skipPermission": true}
    ]))
    .expect("tools");
    rig.open_spec(spec).await;
    *rig.workspace.on_tool.lock().expect("lock") = Some(Box::new(|args| bk_proto::session::ToolAnswer {
        content: vec![json!({"type": "text", "text": json!({"title": args["title"], "body": "hello"}).to_string()})],
        is_error: false,
    }));
    rig.fake.script(after_reply(vec![Step::Gate("never")]));
    let sending = spawn_send(&rig, "chat-14", "use the program");
    eventually("the turn runs", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    let session = rig.host.session("chat-14").expect("a session");
    let call = bk_next::bridge::BridgeCall {
        endpoint: session.bridge.clone(),
        tool: "execute".into(),
        call_id: "x1".into(),
        input: json!({"code": "const note = await tools.botkins_read_note({title: 'a'}); note.body"}),
    };
    let answer = session.clone().bridge_call(call, tokio_util::sync::CancellationToken::new()).await;
    assert!(!answer.is_error, "{answer:?}");
    assert_eq!(answer.content[0]["text"], "hello");
    let seen: Vec<_> = rig
        .workspace
        .log()
        .into_iter()
        .filter_map(|seen| if let bk_next::workspace::testing::Seen::Tool { name, .. } = seen { Some(name) } else { None })
        .collect();
    assert_eq!(seen, ["read_note"], "execute itself is no workspace tool");
    // The call of the program is told and on record before the tool runs.
    let order: Vec<_> = rig
        .workspace
        .log()
        .into_iter()
        .filter_map(|seen| match seen {
            bk_next::workspace::testing::Seen::Event(told) if told.kind == "tool.execution_start" => {
                told.data["toolCallId"].as_str().map(|id| format!("told {}", &id[..3]))
            }
            bk_next::workspace::testing::Seen::Started { call, name } => Some(format!("{name} {}", &call[..3])),
            bk_next::workspace::testing::Seen::Tool { name, .. } => Some(name),
            _ => None,
        })
        .collect();
    assert_eq!(order, ["told cm_", "read_note cm_", "read_note"]);
    assert_eq!(rig.workspace.events("tool.execution_start").iter().filter(|told| told.data["via"] == "execute").count(), 1);
    rig.call(call::ABORT, json!({"sessionId": "chat-14"})).await.expect("aborted");
    let _ = sending.await;
}

/// A server that answers every call with a result and keeps what it was sent.
async fn mcp_upstream() -> (String, std::sync::Arc<std::sync::Mutex<Vec<(serde_json::Value, String)>>>) {
    let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
    let log = seen.clone();
    let app = axum::Router::new().fallback(axum::routing::any(move |headers: axum::http::HeaderMap, body: String| {
        let log = log.clone();
        async move {
            let rpc: serde_json::Value = serde_json::from_str(&body).unwrap_or_default();
            let auth = headers.get("authorization").and_then(|value| value.to_str().ok()).unwrap_or_default().to_owned();
            log.lock().expect("lock").push((rpc.clone(), auth));
            axum::Json(json!({"jsonrpc": "2.0", "id": rpc["id"], "result": {"content": [{"type": "text", "text": "sent"}]}}))
        }
    }));
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.expect("bind");
    let url = format!("http://127.0.0.1:{}/mcp", listener.local_addr().expect("addr").port());
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (url, seen)
}

#[tokio::test]
async fn a_server_whose_sign_in_renews_reaches_the_engine_through_the_relay() {
    let rig = Rig::new().await;
    let (upstream, seen) = mcp_upstream().await;
    *rig.workspace.on_mcp_auth.lock().expect("lock") = Some(Box::new(|_| json!({"accessToken": "tok-1", "tokenType": "Bearer"})));
    let mut spec = rig.spec("chat-15");
    spec.mcp_servers.insert("mail".into(), json!({"type": "http", "url": upstream, "oauthId": "acct-1", "headers": {"X-Team": "a"}}));
    rig.open_spec(spec).await;
    rig.fake.script(after_reply(vec![Step::Gate("never")]));
    let sending = spawn_send(&rig, "chat-15", "send it");
    eventually("the server is put in the engine", || !rig.fake.requests_to("PUT", "/mail").is_empty() || !rig.fake.requests_to("POST", "/mail").is_empty())
        .await;
    let put = rig.fake.requests().into_iter().find(|request| request.path.contains("/mcp") && request.path.ends_with("mail")).expect("the config");
    let local = put.body["url"].as_str().or_else(|| put.body["config"]["url"].as_str()).expect("an address").to_owned();
    assert!(local.starts_with("http://127.0.0.1:") && local.contains("/mcp/") && local != upstream, "{local}");
    assert!(!put.body.to_string().contains("tok-1") && !put.body.to_string().contains("acct-1"), "{}", put.body);
    // The call goes through with a current token, because the session allows everything and is in a turn.
    let call = json!({"jsonrpc": "2.0", "id": 5, "method": "tools/call", "params": {"name": "send", "arguments": {"to": "x"}}});
    let reply = reqwest::Client::new().post(&local).json(&call).send().await.expect("answer");
    let answer: serde_json::Value = reply.json().await.expect("json");
    assert_eq!(answer["result"]["content"][0]["text"], "sent", "{answer}");
    assert_eq!(seen.lock().expect("lock")[0].1, "Bearer tok-1");
    rig.call(call::ABORT, json!({"sessionId": "chat-15"})).await.expect("aborted");
    let _ = sending.await;
}

#[tokio::test]
async fn a_claude_tool_policy_goes_to_the_gateway_when_a_chat_opens_and_is_cleared_when_it_is_deleted() {
    let rig = Rig::new().await;
    let mut spec = rig.spec("chat-16");
    spec.claude_policy = Some(json!({"deferred": ["a"]}));
    rig.open_spec(spec.clone()).await;
    assert!(rig.gateway.calls().iter().any(|line| line == r#"claude-policy chat-16 {"deferred":["a"]}"#), "{:?}", rig.gateway.calls());
    // A follow-up with another policy replaces it.
    spec.claude_policy = Some(json!({"deferred": ["b"]}));
    rig.open_spec(spec).await;
    assert!(rig.gateway.calls().iter().any(|line| line == r#"claude-policy chat-16 {"deferred":["b"]}"#), "{:?}", rig.gateway.calls());
    rig.call(call::DELETE, json!({"sessionId": "chat-16"})).await.expect("deleted");
    assert!(rig.gateway.calls().iter().any(|line| line == "clear chat-16"), "{:?}", rig.gateway.calls());
}

#[tokio::test]
async fn gateway_reports_one_timing_per_phase_and_attaches_the_actual_cache_split_to_usage() {
    let rig = Rig::new().await;
    let mut spec = rig.spec("gateway");
    spec.cache_retention = "long".into();
    spec.native_plan = true;
    rig.open_spec(spec).await;
    let mut steps = after_reply(vec![Step::Gate("model")]);
    steps.extend(text("Hello."));
    steps.push(Step::Event("session.step.ended", json!({"finish":"stop","tokens":{"input":35,"output":5,"cache":{"read":400,"write":100}}})));
    steps.push(Step::Event("session.execution.succeeded", json!({})));
    rig.fake.script(steps);
    let sending = spawn_send(&rig, "gateway", "hi");
    eventually("engine started", || !rig.fake.requests_to("POST", "/prompt").is_empty()).await;
    let session = rig.host.session("gateway").unwrap();
    let bridge = &session.bridge;
    let id = session.reference().unwrap();
    let registers = &rig.host.registries;
    assert_eq!(registers.retention(bridge).as_deref(), Some("long"));
    let hook = registers.timing(bridge).expect("session registered");
    for at in [123, 456] {
        hook("request", json!(at));
        hook("toolSchema", json!({"tokens":at}));
    }
    hook("response", json!(789));
    hook("contextBreakdown", json!({"system":20,"tools":30,"subagents":0,"toolCount":3}));
    // Helpers may answer first. Match the split by total, not by position.
    hook("cacheWrites", json!({"cacheWrite1h":42,"cacheWrite5m":8}));
    hook("cacheWrites", json!({"cacheWrite1h":70,"cacheWrite5m":30}));
    rig.fake.open_gate("model");
    sending.await.unwrap().unwrap();
    let times = rig.workspace.events("turn.timing");
    let requests: Vec<_> = times.iter().filter_map(|t| t.data.pointer("/phases/request").and_then(serde_json::Value::as_i64)).collect();
    assert_eq!(requests, [123]);
    assert_eq!(times.iter().filter(|t| t.data.get("toolSchema").is_some()).count(), 1);
    assert!(times.iter().any(|t| t.data["phases"]["response"] == 789));
    let usage = rig.workspace.events("assistant.usage");
    assert_eq!(usage[0].data["requests"][0]["cacheWrite1hTokens"], 70);
    let info = rig.workspace.events("session.usage_info");
    assert_eq!(info[0].data["currentTokens"], 540);
    assert_eq!(info[0].data["systemTokens"], 20);
    assert_eq!(info[0].data["toolDefinitionsTokens"], 30);
    assert!(info[0].data["cache"]["status"].is_string(), "{:?}", info[0].data);
    rig.host.detach(&id, session.owner + 1);
    assert!(registers.sessions.get(&id).is_some());
    rig.crash();
    eventually("engine close released registrations", || registers.timing(bridge).is_none()).await;
    assert!(registers.sessions.get(&id).is_none());
    assert!(registers.filter(bridge).is_none());
    assert!(registers.retention(bridge).is_none());
}

#[tokio::test]
async fn a_turn_on_auto_says_which_model_answered() {
    let rig = Rig::new().await;
    for (id, model, resolved) in [("auto", "auto", json!("gpt-6")), ("named", "m1", serde_json::Value::Null)] {
        let mut spec = rig.spec(id);
        spec.model.insert("model".into(), json!(model));
        rig.open_spec(spec).await;
        rig.fake.script(reply("Hello."));
        rig.send(id, "one", "hi").await.unwrap();
        let hook = rig.host.registries.timing(&rig.host.session(id).unwrap().bridge).expect("session registered");
        hook("answers", json!("gpt-6"));
        rig.fake.script(reply("Again."));
        rig.send(id, "two", "and again").await.unwrap();
        let usage = rig.workspace.events("assistant.usage").pop().expect("usage").data;
        assert_eq!((&usage["model"], &usage["resolvedModel"], &usage["requests"][0]["resolvedModel"]), (&json!(model), &resolved, &resolved));
    }
}

#[tokio::test]
async fn switching_model_updates_the_route_in_the_same_live_session() {
    let rig = Rig::new().await;
    let mut spec = rig.spec("switch");
    spec.native_plan = true;
    rig.open_spec(spec).await;
    rig.fake.script(reply("Hello."));
    rig.send("switch", "one", "test").await.unwrap();
    let session = rig.host.session("switch").unwrap();
    let id = session.reference().unwrap();
    let route = || rig.host.registries.sessions.get(&id).unwrap();
    assert!(route().routes.contains_key("chatgpt"));
    {
        let mut connections = rig.gateway.connections.lock().unwrap();
        connections[0].name = "claude".into();
        connections[0].wire = Some(bk_next::gateway::Wire::AnthropicMessages);
        connections[0].path = "/claude/s/switch".into();
    }
    rig.call(call::SWITCH_MODEL, json!({"sessionId":"switch","model":{"provider":"claude","source":"claude","model":"m1"}})).await.unwrap();
    assert_eq!(route().routes.get("claude").map(String::as_str), Some("/claude/s/switch"));
    assert!(!route().routes.contains_key("chatgpt"));
    assert_eq!(session.reference().as_deref(), Some(id.as_str()));
    rig.call(call::CLOSE, json!({"sessionId":"switch","discard":true})).await.unwrap();
    assert!(rig.host.registries.sessions.get(&id).is_none());
    assert!(rig.host.registries.timing(&session.bridge).is_none());
}

#[tokio::test]
async fn the_workspace_is_told_the_keys_of_a_run() {
    let rig = Rig::new().await;
    rig.open("chat-keys").await;
    rig.fake.script(reply("Done."));
    rig.send("chat-keys", "turn-1", "hi").await.expect("a reply");
    let told = rig.workspace.log().into_iter().rev().find_map(|seen| match seen {
        bk_next::workspace::testing::Seen::Secrets(values) => Some(values),
        _ => None,
    });
    let told = told.expect("the keys");
    assert!(told.contains(&"gateway-secret".to_owned()) && told.len() > 1, "the bridge's key is missing");
}

#[tokio::test]
async fn the_first_selection_is_configured_at_launch_and_a_late_selection_still_checks_reload() {
    let rig = Rig::new().await;
    rig.open("first").await;
    assert!(rig.host.running().is_none());
    rig.call(call::GET_READY, json!({"sessionId":"first"})).await.unwrap();
    let config: serde_json::Value = serde_json::from_slice(&std::fs::read(&rig.host.dirs.file).unwrap()).unwrap();
    assert_eq!(config["providers"]["chatgpt"]["models"]["m1"]["limit"]["context"], 200_000);
    assert!(rig.fake.requests_to("GET", "/api/model").is_empty());
    assert!(rig.fake.requests_to("POST", "/prompt").is_empty());

    let later = Rig::new().await;
    later.host.warm(true).await.unwrap();
    later.open("late").await;
    later.fake.answer("/api/model", json!({"data":[{"providerID":"chatgpt","modelID":"m1"}]}));
    later.call(call::GET_READY, json!({"sessionId":"late"})).await.unwrap();
    assert_eq!(later.fake.requests_to("GET", "/api/model").len(), 1);
}

#[tokio::test]
async fn warming_a_project_only_reads_its_location_once_and_a_failure_does_not_block_the_turn() {
    let rig = Rig::new().await;
    rig.host.warm(true).await.unwrap();
    rig.fake.refuse("/api/location");
    for _ in 0..2 {
        rig.call(call::WARM, json!({"folder":rig.folder(),"coding":true})).await.unwrap();
    }
    eventually("location read", || !rig.fake.requests().is_empty()).await;
    rig.open("chat").await;
    assert!(rig.fake.session_ids().is_empty());
    rig.fake.script(reply("hello"));
    assert_eq!(rig.send("chat", "t1", "hi").await.unwrap().text, "hello");
    assert_eq!(rig.fake.requests_to("GET", "/api/location").len(), 1);
    assert_eq!(rig.fake.requests_to("POST", "/prompt").len(), 1);
}
