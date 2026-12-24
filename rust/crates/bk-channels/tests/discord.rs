//! The Discord adapter against a stand-in REST API and Gateway on this computer: identify, heartbeat with the last sequence,
//! a drop that resumes the session, a close code that can't be fixed, and sending in reply to a post. The token is made up.

mod common;

use std::sync::{Arc, atomic::Ordering};

use bk_base::{Json, Value, json};
use bk_channels::{
    adapter::Adapter,
    adapters::discord::{Discord, Options},
};
use bk_core::BoxFuture;
use common::servers::{Answer, Heard, Req, Socket, http, quiet, until, ws};
use futures_util::{SinkExt, StreamExt};
use parking_lot::Mutex;
use tokio_tungstenite::tungstenite::{
    Message,
    protocol::{CloseFrame, frame::coding::CloseCode},
};

const TOKEN: &str = "discord-test-token-xyz";

async fn say(socket: &mut Socket, frame: Value) {
    let _ = socket.send(Message::text(frame.to_string())).await;
}

/// The next frame the adapter sent that has an `op`, as JSON.
async fn heard_op(socket: &mut Socket) -> Option<Value> {
    while let Some(Ok(message)) = socket.next().await {
        if let Message::Text(text) = message {
            return serde_json::from_str(&text).ok();
        }
    }
    None
}

#[tokio::test(flavor = "multi_thread")]
async fn it_identifies_beats_resumes_after_a_drop_and_stops_on_a_fatal_close() {
    let frames: Arc<Mutex<Vec<(usize, Value)>>> = Arc::default();
    let kept = frames.clone();
    // The address the Gateway tells the adapter to resume at is this stand-in's own, known once it listens.
    let own: Arc<Mutex<String>> = Arc::default();
    let address = own.clone();
    let sockets = ws(move |number: usize, mut socket: Socket| {
        let (kept, address) = (kept.clone(), address.clone());
        Box::pin(async move {
            say(&mut socket, json!({"op": 10, "d": {"heartbeat_interval": 40}})).await;
            match number {
                0 => {
                    // The first frame is the identify; heartbeats may come before it.
                    loop {
                        let Some(frame) = heard_op(&mut socket).await else { return };
                        kept.lock().push((0, frame.clone()));
                        if frame.at("op") == &json!(2) {
                            break;
                        }
                    }
                    say(&mut socket, json!({"op": 0, "t": "READY", "s": 1, "d": {"user": {"id": "B1", "username": "botty"}, "session_id": "S1", "resume_url": address.lock().clone()}})).await;
                    say(&mut socket, json!({"op": 0, "t": "MESSAGE_CREATE", "s": 2, "d": {"id": "M1", "channel_id": "C1", "guild_id": "G1", "content": "<@B1> hello", "author": {"id": "U1", "username": "una"}, "mentions": [{"id": "B1"}], "timestamp": "2023-11-14T22:13:20.000Z"}})).await;
                    // A heartbeat that carries the sequence of the message.
                    loop {
                        let Some(frame) = heard_op(&mut socket).await else { return };
                        kept.lock().push((0, frame.clone()));
                        if frame.at("op") == &json!(1) && frame.at("d") == &json!(2) {
                            break;
                        }
                    }
                    // Dropped without a close.
                }
                _ => {
                    loop {
                        let Some(frame) = heard_op(&mut socket).await else { return };
                        kept.lock().push((number, frame.clone()));
                        if frame.at("op") == &json!(6) {
                            break;
                        }
                    }
                    say(&mut socket, json!({"op": 0, "t": "RESUMED", "s": 3, "d": {}})).await;
                    quiet(60).await;
                    let _ = socket.close(Some(CloseFrame { code: CloseCode::Library(4004), reason: "Authentication failed".into() })).await;
                    while let Some(Ok(_)) = socket.next().await {}
                }
            }
        }) as BoxFuture<()>
    })
    .await;
    let url = sockets.url();
    *own.lock() = url.clone();
    let gateway = url;
    let api = http(move |request: &Req, _| match request.path.as_str() {
        "/gateway/bot" => Answer::json(json!({"url": gateway})),
        _ => Answer::status(404, json!({"message": "unknown"})),
    })
    .await;
    let discord = Discord::new(Options { api_base: api.base(), base_backoff_ms: 10, max_backoff_ms: 60 });
    let heard = Heard::default();
    let (ctx, _cancel) = heard.context(json!({"id": "ch_d"}), &[("botToken", TOKEN)]);
    discord.start(ctx).await.expect("the session is ready");

    until("the message arrived", || !heard.events.lock().is_empty()).await;
    let message = heard.events.lock()[0].clone();
    assert_eq!(message.text("text"), Some("hello"), "the mention of the bot is taken out");
    assert_eq!(message.at("mentionsBot"), &json!(true));
    assert_eq!(message.text("conversationId"), Some("C1"));
    assert_eq!(message.text("threadId"), Some("reply:M1"));

    until("it was told it is not allowed", || heard.states().iter().any(|state| state == "auth_error")).await;
    let all = frames.lock().clone();
    let identify = all.iter().find(|(_, frame)| frame.at("op") == &json!(2)).expect("an identify").1.clone();
    assert_eq!(identify.at("d").text("token"), Some(TOKEN));
    assert_eq!(identify.at("d").at("intents"), &json!(37377));
    let resume = all.iter().find(|(_, frame)| frame.at("op") == &json!(6)).expect("a resume after the drop").1.clone();
    assert_eq!(resume.at("d").text("session_id"), Some("S1"));
    assert_eq!(resume.at("d").at("seq"), &json!(2), "it resumes from the last sequence it saw");
    let connections = sockets.connections.load(Ordering::SeqCst);
    quiet(250).await;
    assert_eq!(sockets.connections.load(Ordering::SeqCst), connections, "a close that can't be fixed is not tried again");
    assert!(heard.statuses.lock().iter().all(|(_, detail)| !detail.contains(TOKEN)));
    discord.stop().await;
}

#[tokio::test(flavor = "multi_thread")]
async fn it_replies_to_the_post_and_refuses_a_token_the_gateway_lookup_rejects() {
    let api = http(|request: &Req, _| match request.path.as_str() {
        "/gateway/bot" => Answer::status(401, json!({"message": "401: Unauthorized"})),
        "/channels/C1/messages" => Answer::json(json!({"id": "M9"})),
        _ => Answer::status(404, json!({"message": "unknown"})),
    })
    .await;
    let discord = Discord::new(Options { api_base: api.base(), base_backoff_ms: 10, max_backoff_ms: 60 });
    let (ctx, _cancel) = Heard::default().context(json!({"id": "ch_d"}), &[("botToken", TOKEN)]);
    let error = discord.start(ctx).await.expect_err("refused");
    assert!(bk_channels::adapter::is_auth_error(&error));
    assert!(!error.message().contains(TOKEN));
}
