//! Subagents (`subagents.test.mjs`), with children that answer by a script.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Begin, BoxFuture, Sender, Turn};
use bk_teamwork::{port::Ports, subagents::MAX_PARALLEL};
use tokio::sync::Notify;

use common::{Fixture, Scripted, until};

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("{error}: {text}"))
}

fn agents(fixture: &Fixture) -> Vec<Value> {
    fixture.ws.read().run("r").map(|run| run.extra.list("agents").to_vec()).unwrap_or_default()
}

#[tokio::test]
async fn a_subagent_does_the_task_it_is_given_and_the_run_records_it() {
    let engine = Scripted::new(|seen| {
        Box::pin(async move { Ok(format!("child saw: {}", seen.prompt.rsplit("Task:\n").next().unwrap_or_default().trim())) }) as BoxFuture<_>
    });
    let fixture = Fixture::new(engine.clone());
    let said = fixture
        .call("subagent_run", json!({"async": false, "task": "Inspect workspace", "label": "Workspace check", "readonly": true, "expecting": "one line"}))
        .await;
    let said = parsed(&said.expect("an answer"));
    assert_eq!(said.text("reply"), Some("child saw: Inspect workspace"));
    let seen = engine.seen.lock().clone();
    assert_eq!(seen.len(), 1);
    assert!(seen[0].prompt.starts_with("Subagent: Workspace check.\nRead-only mode: "), "{}", seen[0].prompt);
    assert!(seen[0].prompt.contains("\nExpected output: one line.\n\nTask:\nInspect workspace"));
    assert!(seen[0].prompt.ends_with("Task:\nInspect workspace"));
    assert!(seen[0].turn.child_id.is_some(), "a child's turn has its own id");
    let agents = agents(&fixture);
    assert_eq!(agents.len(), 1);
    assert_eq!(agents[0].text("name"), Some("Workspace check"));
    assert_eq!(agents[0].text("status"), Some("Done"));
    assert_eq!(agents[0].text("result"), Some("child saw: Inspect workspace"));
    assert!(agents[0].number("finished") >= agents[0].number("started"));
}

#[tokio::test]
async fn an_async_subagent_has_status_wait_and_stop() {
    let engine = Scripted::new(|seen| {
        Box::pin(async move {
            if seen.prompt.contains("slow-stop") {
                std::future::pending::<()>().await;
            }
            tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            Ok("async-done".to_owned())
        }) as BoxFuture<_>
    });
    let fixture = Fixture::new(engine);
    let fast = parsed(&fixture.call("subagent_run", json!({"task": "fast-job", "label": "Fast", "async": true})).await.expect("an answer"));
    assert_eq!(fast.at("async"), &json!(true));
    assert_eq!(fast.text("status"), Some("Running"));
    let slow = parsed(&fixture.call("subagent_run", json!({"task": "slow-stop", "label": "Slow", "async": true})).await.expect("an answer"));
    let status = parsed(&fixture.call("subagent_status", json!({})).await.expect("an answer"));
    assert_eq!(status.list("subagents").len(), 2);
    let stopped = parsed(&fixture.call("subagent_stop", json!({"id": slow.at("id")})).await.expect("an answer"));
    assert_eq!(stopped.text("status"), Some("Stopped"));
    let waited = parsed(&fixture.call("subagent_wait", json!({"id": fast.at("id")})).await.expect("an answer"));
    assert_eq!(waited.text("status"), Some("Done"));
    assert_eq!(waited.text("reply"), Some("async-done"));
    until(|| agents(&fixture).iter().all(|agent| agent.text("status") != Some("Running"))).await;
    let agents = agents(&fixture);
    assert_eq!(agents.iter().find(|agent| agent.text("name") == Some("Fast")).and_then(|agent| agent.text("status")), Some("Done"));
    assert_eq!(agents.iter().find(|agent| agent.text("name") == Some("Slow")).and_then(|agent| agent.text("status")), Some("Stopped"));
}

#[tokio::test]
async fn status_and_wait_take_ids_and_name_what_they_accept() {
    let gate = Arc::new(Notify::new());
    let engine = {
        let gate = gate.clone();
        Scripted::new(move |seen| {
            let gate = gate.clone();
            Box::pin(async move {
                if seen.prompt.contains("slow") {
                    gate.notified().await;
                    return Ok("slow finding".to_owned());
                }
                Ok("quick".to_owned())
            }) as BoxFuture<_>
        })
    };
    let fixture = Fixture::new(engine);
    fixture.hub.children.set_wait(50);
    let quick = parsed(&fixture.call("subagent_run", json!({"task": "quick", "async": true})).await.expect("an answer"));
    let slow = parsed(&fixture.call("subagent_run", json!({"task": "slow", "async": true})).await.expect("an answer"));
    until(|| agents(&fixture).iter().any(|agent| agent.text("status") == Some("Done"))).await;
    let one = parsed(&fixture.call("subagent_status", json!({"ids": quick.at("id")})).await.expect("an answer"));
    assert_eq!(one.list("subagents")[0].text("status"), Some("Done"));
    let both = parsed(&fixture.call("subagent_status", json!({"ids": [quick.at("id"), slow.at("id")]})).await.expect("an answer"));
    assert_eq!(both.list("subagents").len(), 2);
    // The wait is capped below any transport limit, and the slow child keeps running past it.
    let started = std::time::Instant::now();
    let waited = parsed(&fixture.call("subagent_wait", json!({"ids": [slow.at("id")], "timeoutSeconds": 3600})).await.expect("an answer"));
    assert!(started.elapsed() < std::time::Duration::from_secs(1));
    assert_eq!(waited.at("timedOut"), &json!(true));
    let message = waited.list("subagents")[0].text("message").unwrap_or_default().to_owned();
    assert!(message.contains("come back to this chat") || message.contains("in this chat"), "{message}");
    let again = parsed(&fixture.call("subagent_wait", json!({"id": slow.at("id"), "timeoutMs": 1})).await.expect("an answer"));
    assert_eq!(again.text("status"), Some("Running"));
    for args in [json!({"subagentId": slow.at("id")}), json!({"timeout": 5})] {
        let refusal = fixture.call("subagent_wait", args).await.expect_err("a refusal");
        assert!(refusal.contains("It accepts: id, ids, timeoutMs, timeoutSeconds"), "{refusal}");
    }
    let refusal = fixture.call("subagent_status", json!({"agent": slow.at("id")})).await.expect_err("a refusal");
    assert!(refusal.contains("It accepts: id, ids"), "{refusal}");
    let refusal = fixture.call("subagent_wait", json!({"timeoutMs": 1, "timeoutSeconds": 1})).await.expect_err("a refusal");
    assert!(refusal.contains("not both"), "{refusal}");
    assert_eq!(agents(&fixture).iter().find(|agent| agent.text("status") == Some("Running")).map(|agent| agent.at("stoppable")), Some(&json!(true)));
    gate.notify_waiters();
}

#[tokio::test]
async fn options_are_checked_before_a_child_starts() {
    let engine = Scripted::saying("cwd-ok");
    let fixture = Fixture::new(engine.clone());
    let refusal = fixture.call("subagent_run", json!({"task": "x", "cwd": "/no/such/folder/for/botkins"})).await.expect_err("a refusal");
    assert!(refusal.contains("does not exist"), "{refusal}");
    let refusal = fixture.call("subagent_run", json!({"task": "x", "model": "nope/not-a-real-model"})).await.expect_err("a refusal");
    assert!(refusal.contains("Unknown subagent model"), "{refusal}");
    let tasks: Vec<Value> = (0..=MAX_PARALLEL).map(|at| json!({"task": format!("t{at}")})).collect();
    let refusal = fixture.call("subagent_run", json!({"tasks": tasks})).await.expect_err("a refusal");
    assert!(refusal.contains(&format!("at most {MAX_PARALLEL}")), "{refusal}");
    assert!(engine.seen.lock().is_empty(), "no child started for any of them");
}

#[tokio::test]
async fn a_message_to_a_finished_subagent_continues_it() {
    let worker = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let engine = {
        let worker = worker.clone();
        Scripted::new(move |seen| {
            let worker = worker.clone();
            Box::pin(async move {
                let mut held = worker.lock();
                held.push(seen.prompt);
                Ok(if held.len() == 1 { "first answer" } else { "second answer" }.to_owned())
            }) as BoxFuture<_>
        })
    };
    let fixture = Fixture::new(engine);
    fixture.call("subagent_run", json!({"async": false, "task": "Inspect", "label": "Checker"})).await.expect("an answer");
    let agent = agents(&fixture)[0].clone();
    let id = agent.text("id").unwrap_or_default().to_owned();
    assert_eq!(agent.text("result"), Some("first answer"));
    assert!(agent.get("messages").is_none(), "an answer is kept once, as the result");
    let message = |id: &str, text: &str| fixture.hub.message(&fixture.ws, &fixture.chat, id, text, None).map_err(|error| error.message().to_owned());
    assert_eq!(message("nope", "Hello").expect_err("a refusal"), "That subagent is no longer listed.");
    assert_eq!(message(&id, "  ").expect_err("a refusal"), "Write a message first.");
    assert_eq!(message(&id, "Which file?").expect("taken"), json!({"delivery": "follow-up"}));
    until(|| agents(&fixture)[0].text("status") == Some("Done")).await;
    let agent = agents(&fixture)[0].clone();
    assert_eq!(agent.text("result"), Some("second answer"));
    let lines: Vec<(String, String)> = agent
        .list("messages")
        .iter()
        .map(|line| (line.text("role").unwrap_or_default().to_owned(), line.text("text").unwrap_or_default().to_owned()))
        .collect();
    assert_eq!(lines, [("assistant".to_owned(), "first answer".to_owned()), ("user".to_owned(), "Which file?".to_owned())]);
    let second = worker.lock()[1].clone();
    assert!(second.contains("Task:\nInspect\n\nYou worked on the task above earlier."), "{second}");
    assert!(second.ends_with("You: first answer\n\nNew message:\nWhich file?"), "{second}");
}

/// A helper of the person's own channel turn works at their level, and its row names the run that asked, which is
/// what the turn that tells of the result goes by. What a person writes to it afterwards is not that turn's.
#[tokio::test]
async fn a_helper_of_your_channel_turn_has_your_level_until_a_person_writes_to_it() {
    let engine = Scripted::saying("done");
    let mut fixture = Fixture::new(engine.clone());
    let (ws, chat) = (fixture.ws.clone(), fixture.chat.clone());
    ws.write().chat_mut(&chat).unwrap().extra.insert("channel".into(), json!({"kind": "slack"}));
    let sender = Sender { channel_owner: true, ..Sender::default() };
    let turn = Turn::new(&ws, Begin { chat_id: chat.clone(), run_id: "r".into(), bot_id: "pip".into(), sender, ..Begin::default() });
    assert!(ws.active.hand_on(&mut ws.write(), &fixture.turn, &turn));
    fixture.turn = turn;
    fixture.call("subagent_run", json!({"task": "Inspect", "label": "Checker", "async": true})).await.expect("an answer");
    let row = || ws.read().chat(&chat).and_then(|chat| chat.extra.list("childWork").first().cloned()).unwrap_or_default();
    until(|| row().has("result")).await;
    assert_eq!((row().text("runId"), row().truthy("followUp")), (Some("r"), false));
    assert!(engine.seen.lock()[0].turn.sender.channel_owner);

    let id = agents(&fixture)[0].text("id").unwrap_or_default().to_owned();
    fixture.hub.message(&ws, &chat, &id, "Which file?", None).expect("taken");
    until(|| engine.seen.lock().len() == 2 && row().has("result")).await;
    assert_eq!((row().text("runId"), row().truthy("followUp")), (Some("r"), true));
    assert!(!engine.seen.lock()[1].turn.sender.channel_owner);
}

#[tokio::test]
async fn a_stopped_subagent_stays_stopped_until_the_person_writes_again() {
    let release = Arc::new(Notify::new());
    let worker = Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let engine = {
        let (release, worker) = (release.clone(), worker.clone());
        Scripted::new(move |seen| {
            let (release, worker) = (release.clone(), worker.clone());
            Box::pin(async move {
                let first = {
                    let mut held = worker.lock();
                    held.push(seen.prompt);
                    held.len() == 1
                };
                if first {
                    release.notified().await;
                }
                Ok(format!("answer {}", worker.lock().len()))
            }) as BoxFuture<_>
        })
    };
    let fixture = Fixture::new(engine);
    fixture.call("subagent_run", json!({"task": "Inspect", "label": "Checker", "async": true})).await.expect("an answer");
    let id = agents(&fixture)[0].text("id").unwrap_or_default().to_owned();
    until(|| !worker.lock().is_empty()).await;
    // The scripted engine takes no message mid-turn, so the message waits.
    assert_eq!(fixture.hub.message(&fixture.ws, &fixture.chat, &id, "Also check tax", None).expect("taken"), json!({"delivery": "queue"}));
    assert!(fixture.hub.stop_child(&fixture.ws, &fixture.chat, &id));
    until(|| agents(&fixture)[0].text("status") == Some("Stopped")).await;
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(worker.lock().len(), 1, "nothing restarts a worker the person stopped");
    assert_eq!(agents(&fixture)[0].list("queued").len(), 1);
    fixture.hub.recover_subagents(&fixture.ws);
    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
    assert_eq!(worker.lock().len(), 1, "a restart leaves it stopped too");
    fixture.hub.message(&fixture.ws, &fixture.chat, &id, "Go on", None).expect("taken");
    until(|| agents(&fixture)[0].text("status") == Some("Done")).await;
    assert!(worker.lock()[1].ends_with("New message:\nAlso check tax\n\nGo on"), "{}", worker.lock()[1]);
    assert!(agents(&fixture)[0].get("queued").is_none());
}

#[tokio::test]
async fn a_child_the_computer_stopped_tells_the_bot_why_and_the_person_a_plain_sentence() {
    let failing = |error: bk_base::Error| {
        Scripted::new(move |_| {
            let error = error.clone();
            Box::pin(async move { Err(error) }) as BoxFuture<_>
        })
    };
    let explain = Arc::new(|said: &str| said.replace("/somewhere", "<path removed>"));
    let ask = json!({"async": false, "task": "Look"});

    let fixture = Fixture::with(Ports { engine: failing(bk_base::Error::system("No space left in /somewhere")), explain: explain.clone(), ..Ports::default() });
    let said = parsed(&fixture.call("subagent_run", ask.clone()).await.expect("an answer"));
    assert_eq!(said.text("status"), Some("Failed"));
    assert_eq!(said.text("error"), Some("That didn't work on your computer. No space left in <path removed>"));
    assert_eq!(agents(&fixture)[0].text("detail"), Some("That didn't work on your computer."));

    // A refusal is already a sentence: the bot and the person read the same one.
    let fixture = Fixture::with(Ports { engine: failing(bk_base::Error::new("That model isn't available.")), explain, ..Ports::default() });
    let said = parsed(&fixture.call("subagent_run", ask.clone()).await.expect("an answer"));
    assert_eq!(said.text("error"), Some("That model isn't available."));
    assert_eq!(agents(&fixture)[0].text("detail"), Some("That model isn't available."));

    // With nothing to take secrets out, the system's words are told to no one.
    let fixture = Fixture::new(failing(bk_base::Error::system("No space left in /somewhere")));
    let said = parsed(&fixture.call("subagent_run", ask).await.expect("an answer"));
    assert_eq!(said.text("error"), Some("That didn't work on your computer."));
}
