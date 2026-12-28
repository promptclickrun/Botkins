//! The calls of the apps, and what they are shown meanwhile.

mod common;

use std::sync::Arc;

use bk_base::{Json, JsonMut, Value, json};
use bk_proto::session::call;
use common::{pairs, says, start};
use tokio::sync::Semaphore;

#[tokio::test]
async fn a_shared_chat_cannot_publish_scoped_worker_payloads_through_activity() {
    use bk_state::{Doc, Run, Step};

    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("unused"));
    {
        let mut state = host.ws.write();
        let chat = state.chat_mut("c").unwrap();
        chat.extra.put(
            "helpers",
            json!({
                "one":{"routes":{"thread-job":{"threadId":"thread","messages":["private transcript"]},"other":{"name":"legacy"}}},
                "two":{"threadId":"shared","messages":["private session"]},
                "three":{"messages":["ordinary"]}
            }),
        );
        chat.extra.put("childWork", json!([{"id":"job","delegated":true,"author":{"name":"private sender"}},{"id":"other"}]));
        let mut run = Run { id: "r".into(), chat_id: "c".into(), status: "Completed".into(), ..Run::default() };
        run.extra.put(
            "teamwork",
            json!([
                {"id":"job","threadId":"thread","delegated":true,"status":"answered","toolCallId":"start",
                 "message":"private prompt","reply":"private result","error":"private failure","title":"private title",
                 "delegationSender":{"name":"private name"},"delegationScope":"private scope","steers":[{"text":"private correction"}],
                 "steps":[{"id":"inner","name":"shell","input":"private command","output":"private output"}]},
                {"id":"old","reply":"legacy reply","steps":[{"id":"existing","name":"shell","output":"ok"}]}
            ]),
        );
        run.extra.put(
            "agents",
            json!([
                {"id":"job","prompt":"private ask","result":"private reply"},
                {"id":"nested","parentAgentId":"job","detail":"private detail"},
                {"id":"other","prompt":"legacy"}
            ]),
        );
        for step in [
            json!({"id":"start","name":"tool_call","input":"private request"}),
            json!({"id":"inspect","name":"delegate_teammate","output":"private inspection"}),
            json!({"id":"worker","name":"read","agentId":"nested","input":"private file"}),
        ] {
            run.steps.push(Step::from_map(step.as_object().unwrap().clone()));
        }
        state.add_run(run);
    }
    host.ws.set_team(json!({"chats":{"c":["new-reader"]}}));
    {
        let state = host.ws.read();
        let chat = Value::Object(host.engine.chat_shown(&host.ws, &state, state.chat("c").unwrap()));
        let run = host.engine.run_shown(&host.ws, state.run("r").unwrap());
        assert!(!chat.to_string().contains("private"));
        assert!(!run.to_string().contains("private"));
        assert_eq!(chat.at("childWork"), &json!([{"id":"other"}]));
        assert_eq!(chat.at("helpers").at("one").at("routes").at("other").at("name"), "legacy");
        assert_eq!(chat.at("helpers").at("three").at("messages"), &json!(["ordinary"]));
        assert_eq!(run.list("teamwork")[0].at("status"), "answered");
        assert_eq!(run.list("teamwork")[1].at("reply"), "legacy reply");
        assert_eq!(run.list("agents")[2].at("prompt"), "legacy");
        assert_eq!(state.run("r").unwrap().extra.list("teamwork")[0].at("reply"), "private result");
    }
    for id in ["inner", "start", "inspect", "worker"] {
        let detail = bk_engine::step_detail(&host.ws, "c", "r", id, 256);
        assert!(detail.is_null() || detail == json!({}), "{id}");
    }
    assert_eq!(bk_engine::step_detail(&host.ws, "c", "r", "existing", 256).at("output"), "ok");
}

fn delta(text: &str) -> (&'static str, Value) {
    ("assistant.message_delta", json!({"messageId": "1", "deltaContent": text}))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_from_its_first_message_to_its_end() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |_, _| {
        says("It rains.").after(vec![
            ("tool.execution_start", json!({"toolCallId": "t1", "toolName": "shell", "arguments": {"command": "weather"}})),
            ("tool.execution_complete", json!({"toolCallId": "t1", "success": true, "result": {"content": "rain"}})),
            delta("It rains."),
            ("assistant.usage", json!({"model": "m", "inputTokens": 100, "outputTokens": 20})),
        ])
    });
    let chat = host.call("owner", "createChat", json!(["ada"])).await.unwrap();
    let id = chat.as_str().unwrap().to_owned();
    assert_eq!(host.call("owner", "send", json!([id, "How is the weather?", {"clientMessageId": "m1", "tz": "Europe/Berlin"}])).await.unwrap(), Value::Null);
    host.quiet().await;
    assert_eq!(host.said(&id), pairs(&[("user", "How is the weather?"), ("assistant", "It rains.")]));
    let run = host.ws.read().runs()[0].clone();
    assert_eq!(
        host.call("owner", "stepDetail", json!([id, run.id, "t1"])).await.unwrap(),
        json!({"input": "{\n  \"command\": \"weather\"\n}", "output": "rain"})
    );
    let usage = host.call("owner", "usage", json!([7, {"group": "day"}])).await.unwrap();
    assert_eq!((usage.at("totals").at("turns"), usage.at("totals").at("input")), (&json!(1), &json!(100)));
    let turns = host.call("owner", "usageTurns", json!([{"chatId": id}])).await.unwrap();
    assert_eq!(turns.as_array().unwrap().len(), 1);
    assert_eq!(host.call("owner", "chatUsage", json!([id])).await.unwrap().text("chatId"), Some(id.as_str()));
    assert_eq!(host.call("owner", "chatCache", json!([id])).await.unwrap().text("botName"), Some("Ada"));
    assert_eq!(host.call("owner", "chatUsage", json!(["none"])).await.unwrap_err().message(), "There is no chat with that id.");

    let time = host.ws.read().chat(&id).unwrap().messages.get(1).unwrap().time;
    let reactions = host.call("owner", "reactToMessage", json!([id, 1, time, "👍"])).await.unwrap();
    assert_eq!(reactions.as_array().unwrap().len(), 1);
    let copy = host.call("owner", "forkChat", json!([id, 1])).await.unwrap();
    assert_eq!(host.said(copy.as_str().unwrap()), host.said(&id));
    host.call("owner", "deleteChat", json!([id])).await.unwrap();
    assert!(host.ws.read().chat(&id).is_none() && host.ws.read().runs().iter().all(|run| run.chat_id != id));
    assert_eq!(host.call("owner", "send", json!([id, "Still there?"])).await.unwrap_err().message(), "Unknown chat");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_a_turn_does_is_shown_while_it_works() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| {
        says("Done.")
            .after(vec![delta("Looking at it"), ("tool.execution_start", json!({"toolCallId": "t1", "toolName": "web_search", "arguments": {"query": "x"}}))])
            .when(&held)
            .steerable()
    });
    host.call("owner", "send", json!(["c", "Search"])).await.unwrap();
    host.until("it searches", |host| host.ws.read().runs().first().is_some_and(|run| !run.steps.is_empty())).await;
    host.call("owner", "send", json!(["c", "And then?", {"delivery": "queue", "clientMessageId": "q1"}])).await.unwrap();
    assert_eq!(host.shown("streams"), json!({"c": ""}), "what it said is an update by now");
    assert_eq!(host.shown("steerable"), json!({"c": true}));
    assert!(host.shown("intents").text("c").is_some_and(|intent| !intent.is_empty()), "{}", host.shown("intents"));
    let queued = host.shown("queued");
    let item = &queued.list("c")[0];
    let first = host.ws.read().runs()[0].id.clone();
    assert_eq!((item.text("text"), item.text("clientMessageId"), item.has("steer")), (Some("And then?"), Some("q1"), false));
    let shown = {
        let state = host.ws.read();
        let run = host.engine.run_shown(&host.ws, &state.runs()[0]);
        let chat = host.engine.chat_shown(&host.ws, &state, state.chat("c").unwrap());
        assert!(run.has("lastProgressAt") && !run.has("recovery") && run.list("steps").len() == 1);
        assert!(!chat.has("messages") && !chat.has("sessions"));
        chat
    };
    assert!(shown.yes("canGoal"));

    // The one that waits is sent now, instead of the reply under way.
    let id = item.text("id").unwrap().to_owned();
    host.call("owner", "sendNow", json!(["c", id, {"mode": "interrupt"}])).await.unwrap();
    gate.add_permits(4);
    host.quiet().await;
    assert_eq!(
        host.said("c"),
        pairs(&[("user", "Search"), ("assistant", "Looking at it"), ("user", "And then?"), ("assistant", "Looking at it"), ("assistant", "Done.")])
    );
    assert_eq!(host.shown("queued"), json!({}));
    // The first reply was stopped and no other. Its message is called off, which is what stops it. It is also told to stop,
    // unless its end was quicker than that: then its session is closed, and nothing is left to stop.
    assert_eq!(*host.harness.called_off.lock(), [first]);
    let told = host.harness.called(call::ABORT).len();
    assert!(told <= 1, "it was told to stop {told} times");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_provider_change_discards_the_catalog_cached_by_the_window() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |_, _| says("ok"));
    let options = Default::default();
    host.engine.models(&options).await.unwrap();
    host.engine.models(&options).await.unwrap();
    assert_eq!(host.harness.called(call::MODELS).len(), 1);
    host.ws.tell(bk_core::Event::Told { name: "provider.changed", about: json!({"provider":"codex"}) });
    host.engine.models(&options).await.unwrap();
    assert_eq!(host.harness.called(call::MODELS).len(), 2);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn models_and_their_holds() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("ok"));
    assert_eq!(host.call("owner", "models", json!([])).await.unwrap().as_array().unwrap().len(), 4);
    host.call("owner", "setModel", json!(["chat", "c", {"provider": "codex", "model": "m", "reasoningEffort": "high"}])).await.unwrap();
    assert_eq!(host.ws.read().chat("c").unwrap().model.as_ref().unwrap().text("reasoningEffort"), Some("high"));
    let refused = host.call("owner", "setModel", json!(["chat", "c", {"provider": "codex", "model": "other"}])).await.unwrap_err();
    assert!(!refused.message().is_empty());
    host.call("owner", "setModel", json!(["chat", "c", null, "fast"])).await.unwrap();
    let state = host.ws.read();
    let chat = state.chat("c").unwrap();
    assert_eq!((chat.model.as_ref().and_then(|model| model.text("model")), chat.extra.text("fastMode")), (Some("m"), Some("fast")), "only the speed changed");
    drop(state);
    assert_eq!(host.call("owner", "modelHolds", json!([])).await.unwrap(), json!([]));
    assert_eq!(host.call("owner", "clearModelHold", json!(["everything"])).await.unwrap_err().message(), "Choose a hold to clear.");
    assert_eq!(host.call("owner", "clearModelHold", json!(["provider:codex"])).await.unwrap_err().message(), "There is no hold provider:codex.");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_members_words_are_theirs_whatever_the_call_says() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |_, _| says("Hello Sam."));
    let mut team = bk_team::roles::default_team();
    team.put("groups", json!([{"id": "g_everyone", "name": "Everyone", "roleId": "r_admin"}]));
    team.put("members", json!([{"id": "sam", "name": "Sam", "groupId": "g_everyone"}]));
    host.ws.set_team(team);
    let chat = host.call("sam", "createChat", json!(["ada"])).await.unwrap();
    let id = chat.as_str().unwrap();
    assert_eq!(host.ws.read().chat(id).unwrap().created_by.as_deref(), Some("sam"));
    host.call("sam", "send", json!([id, "Hi", {"author": {"memberId": "owner", "name": "The owner"}}])).await.unwrap();
    host.quiet().await;
    let state = host.ws.read();
    let message = state.chat(id).unwrap().messages.get(0).unwrap();
    assert_eq!((message.extra.at("author").text("memberId"), message.extra.at("author").text("name")), (Some("sam"), Some("Sam")));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_waits_for_an_answer_happens_once_it_is_sent_and_never_when_it_is_lost() {
    use std::sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    };
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("ok"));
    let done = Arc::new(AtomicUsize::new(0));
    let add = |by: usize| {
        let done = done.clone();
        Box::new(move || {
            done.fetch_add(by, Ordering::SeqCst);
        })
    };
    // No such call is being answered.
    host.engine.after_response("call", add(1));
    assert_eq!(done.load(Ordering::SeqCst), 1);
    // The harness is lost, and the new one asks for a call of the same name before the old one is
    // let go: what waits for the new answer isn't lost with the old.
    let old = host.engine.answering("call");
    host.engine.after_response("call", add(10));
    let new = host.engine.answering("call");
    host.engine.after_response("call", add(100));
    drop(old);
    assert_eq!(done.load(Ordering::SeqCst), 1);
    new.sent();
    assert_eq!(done.load(Ordering::SeqCst), 101);
    host.engine.after_response("call", add(1000));
    assert_eq!(done.load(Ordering::SeqCst), 1101);
}

/// Not now on a plan that waits to be accepted: the draft stays readable, plan mode ends, and nothing starts.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_plan_can_be_closed_without_accepting_or_changing_it() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("# Paint the fence\n\n## Buy paint\n\nGreen.\n"));
    let sent = host.send("c", "/plan Paint the fence");
    host.quiet().await;
    // The cards' feature moves a turn's cards onto its reply. It isn't in this host.
    let drawn = host.run(&sent).extra.at("a2uiSurfaces").clone();
    host.ws.write().chat_mut("c").unwrap().messages.last_mut().unwrap().extra.insert("a2uiSurfaces".into(), drawn);
    let card = || host.ws.read().chat("c").unwrap().messages.iter().rev().find_map(|message| message.extra.list("a2uiSurfaces").first().cloned()).unwrap();
    let drawn = card();
    assert_eq!((drawn.at("hostPlan").text("status"), host.chat("c").at("planning")), (Some("draft"), drawn.at("surfaceId")));
    let close = json!({"surfaceId": drawn.at("surfaceId"), "sourceComponentId": "botkins:dismiss", "name": "dismiss", "actionId": "x"});
    assert!(host.engine.plan_action(&host.ws, "c", &close, "member:mia").is_err());
    let (answer, sent) = host.engine.plan_action(&host.ws, "c", &close, "owner").unwrap();
    assert!(sent.is_none() && answer.at("idempotent") == &json!(false));
    let closed = card();
    assert_eq!((closed.text("state"), closed.at("hostPlan").text("status")), (Some("dismissed"), Some("superseded")));
    assert!(host.chat("c").at("planning").is_null() && host.chat("c").text("mode") != Some("plan"));
    let (again, _) = host.engine.plan_action(&host.ws, "c", &close, "owner").unwrap();
    assert_eq!(again.at("idempotent"), &json!(true));
    let read = json!({"surfaceId": drawn.at("surfaceId"), "sourceComponentId": "read", "name": "plan_read", "context": {"revision": 1}});
    assert!(host.engine.plan_action(&host.ws, "c", &read, "owner").unwrap().0.at("planDocument").text("markdown").unwrap().contains("Green."));
    let accept = json!({"surfaceId": drawn.at("surfaceId"), "sourceComponentId": "accept", "name": "plan_accept", "context": {"revision": 1}});
    assert!(host.engine.plan_action(&host.ws, "c", &accept, "owner").is_err(), "a closed plan isn't accepted by a late press");
    // The next message is an ordinary one, not feedback on the plan.
    let sent = host.send("c", "Never mind. What's the weather?");
    host.quiet().await;
    assert!(host.run(&sent).extra.at("planTurn").is_null());
}
