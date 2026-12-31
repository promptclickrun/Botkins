//! What a channel adapter is and what it is given: the contract the manager and the four adapters
//! (Slack, Discord, Telegram, iMessage) keep.
//!
//! Follows the adapter shape of desktop/desktop/channels/index.mjs and adapters/*.mjs: `start` gets
//! the connection, its secrets and the two callbacks (status, message); `send` takes one chunk.

use std::{collections::HashMap, fmt, sync::Arc};

use async_trait::async_trait;
use bk_base::{Error, Result, Value, json};
use bk_core::BoxFuture;
use tokio_util::sync::CancellationToken;

use crate::{format::prepare_outbound_chunks, types::Source};

/// The code an adapter gives to an error that a new credential would fix.
pub const AUTH_ERROR: &str = "CHANNEL_AUTH_ERROR";

/// An error that means the credentials were refused.
pub fn auth_error(message: impl Into<String>) -> Error {
    Error::coded(AUTH_ERROR, message)
}

/// Whether an error is a refusal of credentials.
pub fn is_auth_error(error: &Error) -> bool {
    error.code() == Some(AUTH_ERROR)
}

/// What a channel can show.
#[derive(Clone, Debug, PartialEq)]
pub struct Capabilities {
    /// The most a message may hold, in UTF-16 units.
    pub max_length: usize,
    /// "plain", "slack_mrkdwn", "telegram_html" or "discord_markdown".
    pub markdown_flavor: &'static str,
    pub threads: bool,
    pub files: bool,
    pub typing: bool,
    pub read_receipts: bool,
    /// iMessage only: "advanced" (IMCore bridge) or "basic".
    pub tier: Option<&'static str>,
}

impl Capabilities {
    /// A reply made ready for this channel: formatted, then split to fit.
    pub fn prepare(&self, text: &str) -> Vec<String> {
        prepare_outbound_chunks(text, Some(self.markdown_flavor), &json!(self.max_length))
    }
}

/// The state of a connection and a few words on it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Status {
    pub state: String,
    pub detail: String,
}

impl Status {
    pub fn new(state: &str, detail: impl Into<String>) -> Self {
        Self { state: state.to_owned(), detail: detail.into() }
    }
}

/// A message from outside as the adapter saw it, with where its attachments' bytes come from.
#[derive(Clone, Debug)]
pub struct Event {
    pub raw: Value,
    pub sources: Vec<Source>,
}

impl Event {
    pub fn new(raw: Value) -> Self {
        Self { raw, sources: Vec::new() }
    }
}

/// The credentials of one connection, read from the vault for the moment they are needed.
/// Never printed: `Debug` shows only which keys there are.
#[derive(Clone, Default)]
pub struct Secrets(HashMap<String, String>);

impl Secrets {
    pub fn new(values: HashMap<String, String>) -> Self {
        Self(values)
    }

    /// The secret, trimmed; empty when there is none.
    pub fn get(&self, key: &str) -> String {
        self.0.get(key).map(|value| bk_base::js::trim(value).to_owned()).unwrap_or_default()
    }
}

impl fmt::Debug for Secrets {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut keys: Vec<_> = self.0.keys().collect();
        keys.sort();
        f.debug_list().entries(keys).finish()
    }
}

/// Takes a status from the adapter.
pub type OnStatus = Arc<dyn Fn(Status) + Send + Sync>;
/// Takes a message from the adapter and answers when it has been handled.
pub type OnMessage = Arc<dyn Fn(Event) -> BoxFuture<()> + Send + Sync>;

/// What an adapter is started with.
#[derive(Clone)]
pub struct StartContext {
    pub connection: Value,
    pub secrets: Secrets,
    /// Ends when the manager stops the connection.
    pub cancel: CancellationToken,
    pub on_status: OnStatus,
    pub on_message: OnMessage,
    pub node: Option<Arc<dyn NodeBridge>>,
}

/// What the adapter is asked to send.
#[derive(Clone, Debug, Default)]
pub struct Outgoing {
    pub conversation_id: String,
    pub thread_id: Option<String>,
    pub text: String,
}

/// Where a typing signal or a read receipt goes.
#[derive(Clone, Debug, Default)]
pub struct Place {
    pub conversation_id: String,
    pub thread_id: Option<String>,
}

/// What happened to a send.
#[derive(Clone, Debug, Default)]
pub struct Delivery {
    pub id: String,
    /// True only with a delivery receipt for every part. A successful send alone is not delivery.
    pub delivered: bool,
}

/// Stop at the first unconfirmed part. Only report delivery if every part has a receipt.
pub(crate) async fn send_parts(adapter: &dyn Adapter, conversation: &str, thread: Option<&str>, chunks: &[String]) -> Result<&'static str> {
    let mut delivered = !chunks.is_empty();
    for (index, chunk) in chunks.iter().enumerate() {
        let to = Outgoing { conversation_id: conversation.into(), thread_id: thread.map(str::to_owned), text: chunk.clone() };
        match adapter.send(&to).await {
            Ok(sent) => delivered &= sent.delivered,
            Err(error) if index > 0 && adapter.imsg_status().is_some() => {
                return Err(Error::new(format!("{index} of {} parts sent. {}", chunks.len(), error.message())));
            }
            Err(error) => return Err(error),
        }
    }
    Ok(if delivered { "delivered" } else { "" })
}

/// What a test of a connection found.
#[derive(Clone, Debug, Default)]
pub struct Tested {
    pub ok: bool,
    /// Set when the adapter names the state; otherwise `connected` or `auth_error` by `ok`.
    pub state: Option<String>,
    pub detail: String,
    pub imsg: Option<Value>,
}

/// One request that the Link got for a webhook route.
#[derive(Clone, Debug, Default)]
pub struct WebhookRequest {
    pub method: String,
    pub headers: Value,
    pub raw_body: String,
}

/// What an adapter answers a webhook with.
#[derive(Clone, Debug)]
pub struct WebhookOutcome {
    pub status: u16,
    pub body: Value,
    pub events: Vec<Event>,
}

/// A Mac that runs iMessage for this connection, reached over the owner's own computers.
#[async_trait]
pub trait NodeBridge: Send + Sync {
    /// `{ action: "start"|"poll"|"stop", cursor }`: what the node saw since.
    async fn watch(&self, node: &str, connection: &str, bot: &str, action: &str, cursor: f64) -> Result<Value>;
    async fn send(&self, node: &str, connection: &str, bot: &str, chat: &str, text: &str) -> Result<Value>;
    async fn presence(&self, node: &str, connection: &str, bot: &str, chat: &str, action: &str) -> Result<Value>;
    /// Whether the node is there and offers iMessage: `{ ok, state, detail }`.
    async fn check_node(&self, node: &str) -> Result<Value>;
}

/// One channel's connection.
#[async_trait]
pub trait Adapter: Send + Sync {
    fn capabilities(&self) -> Capabilities;

    /// Connects, and returns when the first connection stands (Telegram and iMessage: when they
    /// are polling). What goes on after is the adapter's own, until `stop` or `cancel`.
    async fn start(&self, ctx: StartContext) -> Result<()>;

    async fn stop(&self);

    async fn send(&self, to: &Outgoing) -> Result<Delivery>;

    /// Whether a typing signal is sent while the bot works.
    fn can_type(&self) -> bool {
        false
    }

    async fn typing(&self, _at: &Place) -> Result<()> {
        Ok(())
    }

    /// Takes the typing signal down at once.
    async fn stop_typing(&self, _at: &Place) {}

    /// Whether an accepted message is marked read.
    fn can_mark_read(&self) -> bool {
        false
    }

    async fn mark_read(&self, _at: &Place) {}

    /// Whether the credentials work, without sending anything.
    async fn test(&self, connection: &Value, secrets: &Secrets, node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested>;

    /// What iMessage knows of its Mac, when this is iMessage.
    fn imsg_status(&self) -> Option<Value> {
        None
    }

    /// A request on the connection's webhook route. `None` when the adapter has no webhook.
    async fn handle_webhook(&self, _request: &WebhookRequest) -> Option<WebhookOutcome> {
        None
    }
}

/// Makes an adapter for one connection.
pub type Factory = Arc<dyn Fn(&Value, Option<Arc<dyn NodeBridge>>) -> Arc<dyn Adapter> + Send + Sync>;

/// The delay before the next attempt: `base * 2^attempt`, at most `max`.
pub fn backoff(base_ms: u64, max_ms: u64, attempt: u32) -> u64 {
    max_ms.min(base_ms.saturating_mul(1u64.checked_shl(attempt.min(32)).unwrap_or(u64::MAX)))
}
