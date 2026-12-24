//! The Telegram adapter against a stand-in Bot API on this computer: long polling with offsets, drops, a rate limit,
//! a refused token, sending with the fallback for text Telegram can't parse, and that nothing asks once it is stopped.
//! The token is made up.

mod common;

use std::sync::Arc;

use bk_base::{Json, json};
use bk_channels::{
    adapter::{Adapter, Outgoing, is_auth_error},
    adapters::telegram::{Options, Telegram},
};
use common::servers::{Answer, Heard, Req, http, ok, quiet, until};

const TOKEN: &str = "123456:tg-test-token-abcdef";

fn adapter(base: &str) -> Telegram {
    Telegram::new(Options { api_base: base.to_owned(), poll_timeout_secs: 1, base_backoff_ms: 10, max_backoff_ms: 60 })
}

fn bot_path(method: &str) -> String {
    format!("/bot{TOKEN}/{method}")
}

fn update(id: i64, text: &str) -> bk_base::Value {
    json!({"update_id": id, "message": {"message_id": id, "date": 1_700_000_000, "text": text, "chat": {"id": 5, "type": "private"}, "from": {"id": 5, "first_name": "Una", "is_bot": false}}})
}

#[tokio::test(flavor = "multi_thread")]
async fn it_polls_with_offsets_backs_off_on_drops_and_rate_limits_and_stops_asking() {
    let server = http(|request: &Req, nth| {
        if request.path == bot_path("getMe") {
            return ok(json!({"id": 99, "username": "Botty"}));
        }
        if request.path == bot_path("getUpdates") {
            return match nth {
                0 => Answer::dropped(),
                1 => Answer::status(429, json!({"ok": false, "error_code": 429, "description": "Too Many Requests", "parameters": {"retry_after": 1}})),
                2 => ok(json!([update(10, "hello"), update(11, "second")])),
                _ => ok(json!([])).after(40),
            };
        }
        Answer::status(404, json!({"ok": false}))
    })
    .await;
    let telegram = adapter(&server.base());
    let heard = Heard::default();
    let (ctx, _cancel) = heard.context(json!({"id": "ch_t"}), &[("botToken", TOKEN)]);
    telegram.start(ctx).await.expect("it starts");

    until("both messages came in", || heard.events.lock().len() == 2).await;
    let events = heard.events.lock().clone();
    assert_eq!(events[0].text("text"), Some("hello"));
    assert_eq!(events[0].text("conversationId"), Some("5"));
    assert_eq!(events[0].at("sender").text("display"), Some("Una"));
    assert_eq!(events[0].at("isDirect"), &json!(true));
    assert_eq!(events[1].text("text"), Some("second"));

    until("it asks for what comes after the last update", || {
        server.to("/bot").iter().any(|hit| hit.path.ends_with("getUpdates") && hit.body.at("offset") == &json!(12))
    })
    .await;
    let offsets: Vec<_> = server.to(&bot_path("getUpdates")).iter().map(|hit| hit.body.at("offset").as_i64().unwrap_or(-1)).collect();
    assert_eq!(&offsets[..4], [0, 0, 0, 12], "after a drop and a rate limit it asks again from the same place, then moves on: {offsets:?}");
    assert_eq!(heard.events.lock().len(), 2, "no update came in twice");

    let states = heard.states();
    assert_eq!(states.first().map(String::as_str), Some("connected"));
    assert!(states.iter().filter(|state| *state == "reconnecting").count() >= 2, "a drop and a rate limit are both reconnects: {states:?}");
    assert_eq!(states.last().map(String::as_str), Some("connected"), "it says connected again once an answer came");
    assert!(heard.statuses.lock().iter().all(|(_, detail)| !detail.contains(TOKEN)), "the token is in no status");

    telegram.stop().await;
    let asked = server.hits.lock().len();
    quiet(250).await;
    assert_eq!(server.hits.lock().len(), asked, "a stopped adapter asks for nothing more");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refused_token_stops_it_and_says_so_without_the_token() {
    let server = http(|request: &Req, _| {
        if request.path == bot_path("getMe") {
            return ok(json!({"id": 99, "username": "Botty"}));
        }
        Answer::status(401, json!({"ok": false, "error_code": 401, "description": format!("Unauthorized {TOKEN}")}))
    })
    .await;
    let telegram = adapter(&server.base());
    let heard = Heard::default();
    let (ctx, _cancel) = heard.context(json!({"id": "ch_t"}), &[("botToken", TOKEN)]);
    telegram.start(ctx).await.expect("getMe works");
    until("it was refused", || heard.states().iter().any(|state| state == "auth_error")).await;
    let asked = server.to(&bot_path("getUpdates")).len();
    quiet(200).await;
    assert_eq!(server.to(&bot_path("getUpdates")).len(), asked, "it doesn't keep asking with a token that was refused");
    assert!(heard.statuses.lock().iter().all(|(_, detail)| !detail.contains(TOKEN)));
    telegram.stop().await;

    let failing = http(|_, _| Answer::status(401, json!({"ok": false}))).await;
    let again = adapter(&failing.base());
    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_t"}), &[("botToken", TOKEN)]);
    let error = again.start(ctx).await.expect_err("a refused token stops the start");
    assert!(is_auth_error(&error));
    assert!(!error.message().contains(TOKEN));

    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_t"}), &[]);
    assert!(is_auth_error(&adapter(&failing.base()).start(ctx).await.expect_err("no token")));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_message_telegram_cannot_parse_is_sent_again_as_plain_text() {
    let server = http(|request: &Req, nth| {
        if request.path == bot_path("getMe") {
            return ok(json!({"id": 99, "username": "Botty"}));
        }
        if request.path == bot_path("getUpdates") {
            return ok(json!([])).after(50);
        }
        if request.path == bot_path("sendMessage") {
            return if nth == 0 {
                Answer::status(400, json!({"ok": false, "error_code": 400, "description": "Bad Request: can't parse entities: Unsupported start tag"}))
            } else {
                ok(json!({"message_id": 77}))
            };
        }
        ok(json!(true))
    })
    .await;
    let telegram = Arc::new(adapter(&server.base()));
    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_t"}), &[("botToken", TOKEN)]);
    telegram.start(ctx).await.expect("it starts");
    let delivery = telegram.send(&Outgoing { conversation_id: "5".into(), thread_id: Some("topic:9".into()), text: "<b>hi".into() }).await.expect("it is sent");
    assert_eq!(delivery.id, "77");
    let sent = server.to(&bot_path("sendMessage"));
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[0].body.text("parse_mode"), Some("HTML"));
    assert!(!sent[1].body.has("parse_mode"), "the second try is plain");
    assert_eq!(sent[1].body.at("message_thread_id"), &json!(9), "in the same topic");
    assert_eq!(sent[1].body.text("text"), Some("<b>hi"));
    telegram.stop().await;
}
