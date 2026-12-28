//! A bot asks its teammates (`teamwork.test.mjs`), with children that answer by a script.

mod common;

use std::{sync::Arc, time::Duration};

use bk_base::{Json, Value, json};
use bk_core::BoxFuture;
use bk_teamwork::teamwork::helper_session_id;
use tokio::sync::Notify;

use common::{Fixture, Scripted, until};

fn parsed(text: &str) -> Value {
    serde_json::from_str(text).unwrap_or_else(|error| panic!("{error}: {text}"))
}

#[tokio::test]
async fn a_teammate_answers_in_its_own_session_and_the_ask_is_recorded() {
    let engine = Scripted::new(|seen| {
        Box::pin(async move { Ok(format!("Scout found 3 sources for: {}", seen.prompt.split('\n').nth(1).unwrap_or_default())) }) as BoxFuture<_>
    });
    let fixture = Fixture::new(engine.clone()).scheduled();
    let said = fixture.call("ask_teammate", json!({"teammate": "@scout", "message": "Find sources on tide tables", "expecting": "three links"})).await;
    let said = parsed(&said.expect("an answer"));
    assert_eq!(said, json!({"teammate": "Scout", "reply": "Scout found 3 sources for: Find sources on tide tables"}));
    let seen = engine.seen.lock().clone();
    assert_eq!(seen.len(), 1);
    // The teammate got only the message written for it, in its own session, as itself.
    assert_eq!(seen[0].prompt, "Message from Pip (Everyday helper):\nFind sources on tide tables\n\nWhat they need back: three links");
    let chat = fixture.ws.read().chat(&fixture.chat).cloned().expect("the chat");
    assert_eq!(seen[0].session.as_deref(), Some(helper_session_id(&chat, "scout").as_str()));
    assert!(!seen[0].discard);
    let asks = fixture.asks();
    assert_eq!(asks.len(), 1);
    let ask = &asks[0];
    assert_eq!(
        json!({"botId": ask.at("botId"), "fromBotId": ask.at("fromBotId"), "message": ask.at("message"), "expecting": ask.at("expecting"), "status": ask.at("status"), "reply": ask.at("reply")}),
        json!({"botId": "scout", "fromBotId": "pip", "message": "Find sources on tide tables", "expecting": "three links", "status": "answered", "reply": "Scout found 3 sources for: Find sources on tide tables"})
    );
    assert!(ask.number("finished") >= ask.number("started"));
    // `established` is the engine's to set when it opens the session; the exchange is teamwork's.
    let kept = chat.extra.at("helpers").at("scout").list("messages");
    assert_eq!(kept.iter().map(|line| line.text("role").unwrap_or_default()).collect::<Vec<_>>(), ["user", "assistant"]);
    assert_eq!(kept[0].text("askId"), ask.text("id"));
    // A second ask to the same teammate uses the same session.
    fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "And tide charts"})).await.expect("an answer");
    let seen = engine.seen.lock().clone();
    assert_eq!(seen[1].session, seen[0].session);
}

#[tokio::test]
async fn an_expired_wait_says_pending_once_and_the_late_answer_is_kept_for_the_chat() {
    let gate = Arc::new(Notify::new());
    let engine = {
        let gate = gate.clone();
        Scripted::new(move |_| {
            let gate = gate.clone();
            Box::pin(async move {
                gate.notified().await;
                Ok("Scout's finding".to_owned())
            }) as BoxFuture<_>
        })
    };
    let fixture = Fixture::new(engine.clone()).scheduled();
    fixture.hub.children.set_wait(20);
    let args = json!({"teammate": "Scout", "message": "Inspect"});
    let pending = fixture.call("ask_teammate", args.clone()).await.expect("an answer");
    assert!(pending.contains("is still working"), "{pending}");
    assert_eq!(fixture.call("ask_teammate", args).await.expect("an answer"), pending, "the same ask is the same answer");
    assert_eq!(fixture.asks().len(), 1);
    assert_eq!(fixture.asks()[0].text("status"), Some("working"));
    assert_eq!(engine.seen.lock().len(), 1, "one teammate turn for both");
    gate.notify_waiters();
    until(|| fixture.asks()[0].text("status") == Some("answered")).await;
    let chat = fixture.ws.read().chat(&fixture.chat).cloned().expect("the chat");
    let waiting = chat.extra.list("childWork");
    assert_eq!(waiting.len(), 1);
    assert_eq!(waiting[0].text("kind"), Some("Teammate"));
    assert!(waiting[0].at("result").to_string().contains("Scout's finding"), "the answer waits for the bot to be told");
}

#[tokio::test]
async fn asks_are_limited_deduplicated_and_independently_stoppable() {
    let mode = Arc::new(parking_lot::Mutex::new("ok"));
    let engine = {
        let mode = mode.clone();
        Scripted::new(move |_| {
            let mode = *mode.lock();
            Box::pin(async move {
                match mode {
                    "fail" => Err(bk_base::Error::new("model overloaded")),
                    "hang" => std::future::pending().await,
                    "empty" => Ok(String::new()),
                    _ => Ok("ok".to_owned()),
                }
            }) as BoxFuture<_>
        })
    };
    let fixture = Fixture::new(engine.clone()).scheduled();
    let err = |said: Result<String, String>| said.expect_err("a refusal");
    assert_eq!(
        err(fixture.call("ask_teammate", json!({"teammate": "Nobody", "message": "x"})).await),
        "No teammate is named “Nobody”. Your teammates: Scout, Patch."
    );
    assert!(err(fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "  "})).await).contains("Write the message for Scout"));
    let first = fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "Same"})).await.expect("an answer");
    assert_eq!(fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "Same"})).await.expect("an answer"), first);
    for part in 0..7 {
        fixture.call("ask_teammate", json!({"teammate": "Patch", "message": format!("Part {part}")})).await.expect("an answer");
    }
    assert!(err(fixture.call("ask_teammate", json!({"teammate": "Patch", "message": "One more"})).await).contains("up to 8 times in one reply"));
    assert_eq!(fixture.asks().len(), 8);

    // A teammate that fails or says nothing is reported to the asker.
    for (kind, said) in [("fail", "Scout couldn't answer: model overloaded"), ("empty", "Scout couldn't answer: no reply came back")] {
        *mode.lock() = kind;
        let fresh = Fixture::new(engine.clone()).scheduled();
        let refusal = err(fresh.call("ask_teammate", json!({"teammate": "Scout", "message": kind})).await);
        assert!(refusal.contains(said), "{refusal}");
        assert_eq!(fresh.asks()[0].text("status"), Some("failed"));
    }

    // The person can stop the teammate on its own.
    *mode.lock() = "hang";
    let hanging = Arc::new(Fixture::new(engine).scheduled());
    let asking = {
        let hanging = hanging.clone();
        tokio::spawn(async move { hanging.call("ask_teammate", json!({"teammate": "Scout", "message": "Slow one"})).await })
    };
    until(|| hanging.asks().first().is_some_and(|ask| ask.text("status") == Some("working"))).await;
    let id = hanging.asks()[0].text("id").unwrap_or_default().to_owned();
    assert!(hanging.hub.stop_child(&hanging.ws, &hanging.chat, &id));
    let stopped = tokio::time::timeout(Duration::from_secs(5), asking).await.expect("the ask ends").expect("no panic");
    assert!(stopped.is_err());
    assert_eq!(hanging.asks()[0].text("status"), Some("stopped"));
    assert!(!hanging.hub.stop_child(&hanging.ws, &hanging.chat, &id), "nothing is left to stop");
}

#[tokio::test]
async fn a_fresh_ask_keeps_nothing_and_makes_no_chat() {
    let engine = Scripted::saying("Reviewed");
    let fixture = Fixture::new(engine.clone()).scheduled();
    let chats = fixture.ws.read().chats().len();
    let said =
        fixture.call("ask_teammate", json!({"teammate": "Scout", "message": "Look again with fresh eyes", "session": "fresh"})).await.expect("an answer");
    assert_eq!(parsed(&said).text("reply"), Some("Reviewed"));
    let seen = engine.seen.lock().clone();
    assert!(seen[0].discard, "a one-shot leaves no session behind");
    let asks = fixture.asks();
    let state = fixture.ws.read();
    assert!(state.chat(&fixture.chat).is_some_and(|chat| chat.extra.at("helpers").at("scout").is_null()), "nothing is kept on the asking chat");
    assert!(state.key("scopedHelpers").as_object().is_none_or(|kept| kept.is_empty()));
    assert_eq!(state.chats().len(), chats, "no ask made a chat");
    assert_eq!(asks[0].text("session"), Some("fresh"), "the card says where the ask ran");
}
