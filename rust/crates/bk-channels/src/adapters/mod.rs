//! The four channel adapters and what they share: Slack, Discord, Telegram and iMessage.
//!
//! Follows desktop/desktop/channels/adapters/*.mjs. Each adapter keeps the connection of one channel
//! connection: it opens it, reads what comes in, hands it to the manager as an [`Event`], and sends
//! what the manager gives it. None of them keeps a secret anywhere but in memory.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Value, js, json};
use futures_util::StreamExt as _;
use tokio::net::TcpStream;
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message};
use tokio_util::sync::CancellationToken;

use crate::adapter::{Adapter, Factory, NodeBridge};

pub mod discord;
pub mod imessage;
pub mod slack;
pub mod telegram;

/// The socket of Slack's Socket Mode and Discord's Gateway.
pub(crate) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// What one read of a socket gave.
pub(crate) enum Frame {
    Text(String),
    /// The other side closed, with its code when it gave one.
    Closed(Option<u16>),
}

/// The next text of a socket. Pings are answered by the library; binary frames are skipped.
pub(crate) async fn next_frame(socket: &mut Socket) -> Frame {
    loop {
        match socket.next().await {
            Some(Ok(Message::Text(text))) => return Frame::Text(text.as_str().to_owned()),
            Some(Ok(Message::Close(frame))) => return Frame::Closed(frame.map(|frame| u16::from(frame.code))),
            Some(Ok(_)) => {}
            Some(Err(_)) | None => return Frame::Closed(None),
        }
    }
}

/// Waits for `delay_ms`, or until the connection is stopped. True when it was stopped.
pub(crate) async fn cancelled_during(cancel: &CancellationToken, delay_ms: u64) -> bool {
    tokio::select! {
        () = cancel.cancelled() => true,
        () = tokio::time::sleep(Duration::from_millis(delay_ms)) => cancel.is_cancelled(),
    }
}

/// `String(value ?? "")`.
pub(crate) fn text_of(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

/// `String(a || b || c || fallback)`: the first of these that counts as true.
pub(crate) fn first_of(values: &[&Value], fallback: &str) -> String {
    values.iter().find(|value| bk_base::json::truthy(value)).map_or_else(|| fallback.to_owned(), |value| js::string(value))
}

/// A client for the HTTP APIs of the channels. It sends no cookies and follows what the API says.
pub(crate) fn http_client(timeout: Duration) -> reqwest::Client {
    reqwest::Client::builder().timeout(timeout).user_agent("botkins").build().unwrap_or_default()
}

/// `{ ok: false, detail }` for a test that couldn't run.
pub(crate) fn failed(detail: impl Into<String>) -> crate::adapter::Tested {
    crate::adapter::Tested { ok: false, state: None, detail: detail.into(), imsg: None }
}

/// The adapters Botkins has, by kind of channel. `node` is the bridge to a Mac node host for iMessage.
pub fn built_in() -> Vec<(&'static str, Factory)> {
    let slack: Factory = Arc::new(|_, _| Arc::new(slack::Slack::new(slack::Options::default())) as Arc<dyn Adapter>);
    let discord: Factory = Arc::new(|_, _| Arc::new(discord::Discord::new(discord::Options::default())) as Arc<dyn Adapter>);
    let telegram: Factory = Arc::new(|_, _| Arc::new(telegram::Telegram::new(telegram::Options::default())) as Arc<dyn Adapter>);
    let imessage: Factory =
        Arc::new(|_, node: Option<Arc<dyn NodeBridge>>| Arc::new(imessage::IMessage::new(imessage::Options::system(), node)) as Arc<dyn Adapter>);
    vec![("slack", slack), ("telegram", telegram), ("discord", discord), ("imessage", imessage)]
}

/// An error for a socket that failed in a way the person can't act on.
pub(crate) fn socket_error(what: &str) -> Error {
    Error::new(format!("{what} WebSocket error."))
}

/// `{ ok: true }` for a webhook that has nothing to do.
pub(crate) fn ok_body() -> Value {
    json!({"ok": true})
}
