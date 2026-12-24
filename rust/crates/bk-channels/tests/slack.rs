//! The Slack adapter against a stand-in Web API and Socket Mode server on this computer: events are acknowledged, a repeated
//! event comes in once, a refresh and a drop both connect again (never two sockets at once), and a stopped adapter is quiet.
//! The tokens are made up.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_channels::{
    adapter::{Adapter, Outgoing, is_auth_error},
    adapters::slack::{Options, Slack},
};
use bk_core::BoxFuture;
use common::servers::{Answer, Heard, Req, Socket, http, quiet, until, ws};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use tokio_tungstenite::tungstenite::Message;

const BOT: &str = "xoxb-test-bot-token-1";
const APP: &str = "xapp-test-app-token-2";

fn adapter(base: &str) -> Slack {
    Slack::new(Options { api_base: base.to_owned(), base_backoff_ms: 10, max_backoff_ms: 60 })
}

fn dm(event_id: &str, ts: &str, text: &str) -> Value {
    json!({"type": "events_api", "envelope_id": format!("env-{event_id}"), "payload": {"event_id": event_id, "event": {"type": "message", "channel": "D1", "channel_type": "im", "user": "U1", "text": text, "ts": ts}}})
}

async fn say(socket: &mut Socket, frame: Value) {
    let _ = socket.send(Message::text(frame.to_string())).await;
}

#[tokio::test(flavor = "multi_thread")]
async fn it_acknowledges_dedupes_reconnects_with_one_socket_and_goes_quiet_when_stopped() {
    let acks: Arc<Mutex<Vec<String>>> = Arc::default();
    let kept = acks.clone();
    let sockets = ws(move |number: usize, mut socket: Socket| {
        let kept = kept.clone();
        Box::pin(async move {
            say(&mut socket, json!({"type": "hello"})).await;
            match number {
                0 => {
                    say(&mut socket, dm("Ev1", "1700000000.000100", "hi there")).await;
                    say(&mut socket, dm("Ev1", "1700000000.000100", "hi there")).await;
                    // The same post under another event id is still the same post.
                    say(&mut socket, dm("Ev1b", "1700000000.000100", "hi there")).await;
                    for _ in 0..3 {
                        if let Some(Ok(Message::Text(text))) = socket.next().await {
                            kept.lock().push(
                                serde_json::from_str::<Value>(&text)
                                    .map(|frame| frame.at("envelope_id").as_str().unwrap_or_default().to_owned())
                                    .unwrap_or_default(),
                            );
                        }
                    }
                    say(&mut socket, json!({"type": "disconnect", "reason": "refresh_requested"})).await;
                    while let Some(Ok(_)) = socket.next().await {}
                }
                1 => {
                    say(&mut socket, dm("Ev2", "1700000001.000100", "second socket")).await;
                    quiet(60).await;
                    // Dropped without a close: the way a network goes.
                }
                _ => while let Some(Ok(_)) = socket.next().await {},
            }
        }) as BoxFuture<()>
    })
    .await;
    let url = sockets.url();
    let api = http(move |request: &Req, _| match request.path.as_str() {
        "/auth.test" => Answer::json(json!({"ok": true, "user_id": "UBOT", "bot_id": "BBOT", "team": "Acme"})),
        "/apps.connections.open" => Answer::json(json!({"ok": true, "url": url})),
        "/chat.postMessage" => Answer::json(json!({"ok": true, "ts": "1700000002.000100"})),
        _ => Answer::status(404, json!({"ok": false, "error": "unknown_method"})),
    })
    .await;

    let slack = adapter(&api.base());
    let heard = Heard::default();
    let (ctx, _cancel) = heard.context(json!({"id": "ch_s"}), &[("botToken", BOT), ("appToken", APP)]);
    slack.start(ctx).await.expect("it starts");

    until("both messages and a third connection", || heard.events.lock().len() == 2 && sockets.connections.load(std::sync::atomic::Ordering::SeqCst) >= 3)
        .await;
    let events = heard.events.lock().clone();
    assert_eq!(events[0].text("text"), Some("hi there"));
    assert_eq!(events[0].text("conversationId"), Some("D1"));
    assert_eq!(events[0].at("isDirect"), &json!(true));
    assert_eq!(events[1].text("text"), Some("second socket"));
    assert_eq!(*acks.lock(), ["env-Ev1", "env-Ev1", "env-Ev1b"], "every envelope is acknowledged, a repeat as well");
    assert_eq!(sockets.most.load(std::sync::atomic::Ordering::SeqCst), 1, "one socket for the account, never two at once");
    assert!(api.to("/apps.connections.open").len() >= 3);
    assert!(api.to("/apps.connections.open").iter().all(|hit| hit.authorization == format!("Bearer {APP}")), "the app token opens the socket");
    assert!(heard.states().iter().any(|state| state == "reconnecting"));
    assert_eq!(heard.states().last().map(String::as_str), Some("connected"));
    assert!(heard.statuses.lock().iter().all(|(_, detail)| !detail.contains(BOT) && !detail.contains(APP)));

    slack.send(&Outgoing { conversation_id: "D1".into(), thread_id: Some("1700000000.000100".into()), text: "hello".into() }).await.expect("sent");
    let posted = api.to("/chat.postMessage");
    assert_eq!(posted[0].body.text("channel"), Some("D1"));
    assert_eq!(posted[0].body.text("thread_ts"), Some("1700000000.000100"));
    assert_eq!(posted[0].authorization, format!("Bearer {BOT}"));

    slack.stop().await;
    until("the socket is closed", || sockets.live.load(std::sync::atomic::Ordering::SeqCst) == 0).await;
    let (opened, seen) = (sockets.connections.load(std::sync::atomic::Ordering::SeqCst), api.hits.lock().len());
    quiet(250).await;
    assert_eq!(
        (sockets.connections.load(std::sync::atomic::Ordering::SeqCst), api.hits.lock().len()),
        (opened, seen),
        "nothing connects or asks once it is stopped"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn refused_tokens_stop_the_start_and_stay_out_of_the_message() {
    let api = http(|request: &Req, _| match request.path.as_str() {
        "/auth.test" => Answer::json(json!({"ok": false, "error": "invalid_auth"})),
        _ => Answer::status(404, json!({"ok": false})),
    })
    .await;
    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_s"}), &[("botToken", BOT), ("appToken", APP)]);
    let error = adapter(&api.base()).start(ctx).await.expect_err("refused");
    assert!(is_auth_error(&error));
    assert!(!error.message().contains(BOT));

    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_s"}), &[("botToken", BOT)]);
    assert!(adapter(&api.base()).start(ctx).await.is_err(), "the app token is needed too");
}
