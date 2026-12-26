//! Telegram through the Bot API with long polling (`getUpdates`): outbound HTTPS only.
//!
//! Follows desktop/desktop/channels/adapters/telegram.mjs. The credential is the BotFather token;
//! it comes from the vault, lives only in memory and is taken out of every error and status that
//! could carry it (a request URL holds it). `handle_webhook` serves Telegram's webhook mode.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use super::{cancelled_during, failed, first_of, http_client, ok_body, text_of};
use crate::{
    adapter::{
        Adapter, Capabilities, Delivery, Event, NodeBridge, Outgoing, Place, Secrets, StartContext, Status, Tested, WebhookOutcome, WebhookRequest, auth_error,
        backoff,
    },
    types::Source,
};

const API_BASE: &str = "https://api.telegram.org";

/// How the adapter is set up: where Telegram is, how long a poll waits, and how fast it tries again.
#[derive(Clone, Debug)]
pub struct Options {
    pub api_base: String,
    pub poll_timeout_secs: u64,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
}

impl Default for Options {
    fn default() -> Self {
        Self { api_base: API_BASE.into(), poll_timeout_secs: 25, base_backoff_ms: 1000, max_backoff_ms: 30_000 }
    }
}

/// What went wrong with one call.
enum Failure {
    /// The call was given up because the connection stopped.
    Aborted,
    Failed {
        error: Error,
        /// How long Telegram asked to wait (a rate limit).
        retry_after_ms: Option<u64>,
    },
}

impl Failure {
    fn plain(error: Error) -> Self {
        Self::Failed { error, retry_after_ms: None }
    }

    fn into_error(self) -> Error {
        match self {
            Self::Aborted => Error::new("The request was aborted."),
            Self::Failed { error, .. } => error,
        }
    }
}

/// `text` without the token.
fn redact(text: &str, token: &str) -> String {
    if token.is_empty() { text.to_owned() } else { text.replace(token, "[REDACTED]") }
}

#[derive(Default)]
struct Bot {
    token: String,
    id: f64,
    username: String,
}

struct Live {
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

struct Shared {
    api_base: String,
    poll_secs: u64,
    base_ms: u64,
    max_ms: u64,
    client: reqwest::Client,
    bot: Mutex<Bot>,
    live: Mutex<Option<Live>>,
}

/// The Telegram adapter of one connection.
pub struct Telegram(Arc<Shared>);

impl Telegram {
    pub fn new(options: Options) -> Self {
        let base_ms = options.base_backoff_ms.max(10);
        Self(Arc::new(Shared {
            api_base: options.api_base.trim_end_matches('/').to_owned(),
            poll_secs: options.poll_timeout_secs,
            base_ms,
            max_ms: options.max_backoff_ms.max(base_ms),
            client: http_client(Duration::from_secs(60)),
            bot: Mutex::default(),
            live: Mutex::new(None),
        }))
    }
}

/// `text` without `@username` (and the white space after it), trimmed.
fn strip_mention(text: &str, username: &str) -> String {
    if username.is_empty() {
        return js::trim(text).to_owned();
    }
    let needle = format!("@{username}");
    let (bytes, want) = (text.as_bytes(), needle.as_bytes());
    let word = |byte: u8| byte.is_ascii_alphanumeric() || byte == b'_';
    let mut out = String::with_capacity(text.len());
    let (mut copied, mut at) = (0, 0);
    while at + want.len() <= bytes.len() {
        let here = bytes[at..at + want.len()].eq_ignore_ascii_case(want) && text.is_char_boundary(at) && text.is_char_boundary(at + want.len());
        // `\b` after the name: the next character must not continue a word, if the name ends in one.
        let boundary = bytes.get(at + want.len()).is_none_or(|next| !(word(*next) && word(want[want.len() - 1])));
        if here && boundary {
            out.push_str(&text[copied..at]);
            let after = js::trim_start(&text[at + want.len()..]);
            copied = text.len() - after.len();
            at = copied;
        } else {
            at += 1;
        }
    }
    out.push_str(&text[copied..]);
    js::trim(&out).to_owned()
}

fn thread_fields(thread: Option<&str>) -> Vec<(&'static str, Value)> {
    let Some(thread) = thread.filter(|thread| !thread.is_empty()) else { return Vec::new() };
    let number = |text: &str| Some(js::parse_number(text)).filter(|number| number.is_finite());
    if let Some(id) = thread.strip_prefix("topic:") {
        return number(id).map(|id| vec![("message_thread_id", json::number(id))]).unwrap_or_default();
    }
    if let Some(id) = thread.strip_prefix("reply:") {
        return number(id).map(|id| vec![("reply_parameters", json!({"message_id": json::number(id)}))]).unwrap_or_default();
    }
    number(thread).map(|id| vec![("message_thread_id", json::number(id))]).unwrap_or_default()
}

impl Shared {
    async fn api(&self, method: &str, token: &str, body: Value, cancel: Option<&CancellationToken>, wait: Duration) -> std::result::Result<Value, Failure> {
        let request = self
            .client
            .post(format!("{}/bot{token}/{method}", self.api_base))
            .header("Content-Type", "application/json; charset=utf-8")
            .timeout(wait)
            .body(body.to_string());
        let sent = match cancel {
            Some(cancel) => tokio::select! {
                () = cancel.cancelled() => return Err(Failure::Aborted),
                sent = request.send() => sent,
            },
            None => request.send().await,
        };
        let response = sent.map_err(|error| Failure::plain(Error::new(redact(&error.without_url().to_string(), token))))?;
        let status = response.status().as_u16();
        if status == 401 || status == 403 {
            return Err(Failure::plain(auth_error(format!("Telegram Bot API rejected credentials (HTTP {status})."))));
        }
        let data: Value =
            response.json().await.map_err(|_| Failure::plain(Error::new(format!("Telegram {method} returned non-JSON response (HTTP {status})."))))?;
        if !json::truthy(data.at("ok")) {
            let code = if json::truthy(data.at("error_code")) { js::to_number(data.at("error_code")) } else { f64::from(status) };
            let description = redact(&first_of(&[data.at("description")], &format!("http_{status}")), token);
            if code == 401.0 || code == 403.0 {
                return Err(Failure::plain(auth_error(format!("Telegram authentication error: {description}"))));
            }
            let retry = data.at("parameters").at("retry_after");
            let retry_after_ms = json::truthy(retry).then(|| js::to_number(retry) * 1000.0).filter(|ms| ms.is_finite() && *ms > 0.0).map(|ms| ms as u64);
            return Err(Failure::Failed { error: Error::new(format!("Telegram API {method} failed ({}): {description}", js::number(code))), retry_after_ms });
        }
        Ok(data.at("result").clone())
    }

    async fn call(&self, method: &str, token: &str, body: Value) -> Result<Value> {
        self.api(method, token, body, None, Duration::from_secs(60)).await.map_err(Failure::into_error)
    }

    fn attachment(self: &Arc<Self>, file_id: &str, name: &Value, content_type: &str, size: &Value) -> (Value, Source) {
        let size = js::to_number(size);
        let value = json!({
            "name": first_of(&[name], "attachment"),
            "contentType": content_type.to_lowercase(),
            "size": json::number(if size.is_finite() { size } else { 0.0 }),
        });
        let (shared, file_id) = (self.clone(), file_id.to_owned());
        let source = Source::Fetch(Arc::new(move |limit| {
            let (shared, file_id) = (shared.clone(), file_id.clone());
            Box::pin(async move {
                let token = shared.bot.lock().token.clone();
                let info = shared.call("getFile", &token, json!({"file_id": file_id})).await?;
                let path = first_of(&[info.at("file_path")], "");
                if path.is_empty() {
                    return Err(Error::new("Telegram getFile returned no file_path."));
                }
                let url = format!("{}/file/bot{token}/{path}", shared.api_base);
                super::slack::download(&shared.client, &url, None, limit, "Telegram").await.map_err(|error| Error::new(redact(error.message(), &token)))
            })
        }));
        (value, source)
    }

    fn normalize(self: &Arc<Self>, update: &Value) -> Option<Event> {
        let msg = update.at("message");
        if !json::truthy(msg) || !json::truthy(msg.at("chat")) {
            return None;
        }
        let (bot_id, bot_username) = {
            let bot = self.bot.lock();
            (bot.id, bot.username.clone())
        };
        let raw_text = if !msg.at("text").is_null() { text_of(msg.at("text")) } else { text_of(msg.at("caption")) };
        let chat = msg.at("chat");
        let is_direct = chat.text("type") == Some("private");
        let from = msg.at("from");
        let same_bot = |id: &Value| bot_id != 0.0 && id.as_f64() == Some(bot_id);
        let is_self = same_bot(from.at("id"));
        let is_bot = json::truthy(from.at("is_bot"));
        let entities = if msg.at("entities").is_array() { msg.list("entities") } else { msg.list("caption_entities") };
        let handle = format!("@{}", bot_username.to_lowercase());
        let in_entities = !bot_username.is_empty()
            && entities.iter().any(|entity| {
                entity.text("type") == Some("mention") && {
                    let (offset, length) = (js::to_number(entity.at("offset")), js::to_number(entity.at("length")));
                    offset.is_finite()
                        && length.is_finite()
                        && offset >= 0.0
                        && js::slice(&raw_text, offset as usize, (offset + length).max(0.0) as usize).to_lowercase() == handle
                }
            });
        let in_text = !bot_username.is_empty() && raw_text.to_lowercase().contains(&handle);
        let replied_to_bot = same_bot(msg.at("reply_to_message").at("from").at("id"));
        let mentions_bot = in_entities || in_text || replied_to_bot;
        let text = if mentions_bot { strip_mention(&raw_text, &bot_username) } else { raw_text };

        let thread = if !msg.at("message_thread_id").is_null() {
            Some(format!("topic:{}", js::string(msg.at("message_thread_id"))))
        } else if !is_direct && !msg.at("message_id").is_null() {
            Some(format!("reply:{}", js::string(msg.at("message_id"))))
        } else {
            None
        };

        let mut attachments = Vec::new();
        let mut sources = Vec::new();
        let document = msg.at("document");
        let largest = msg.list("photo").last();
        if json::truthy(document.at("file_id")) {
            let (value, source) = self.attachment(
                &js::string(document.at("file_id")),
                &if json::truthy(document.at("file_name")) { document.at("file_name").clone() } else { json!("document") },
                &first_of(&[document.at("mime_type")], "application/octet-stream"),
                document.at("file_size"),
            );
            attachments.push(value);
            sources.push(source);
        } else if let Some(largest) = largest.filter(|photo| json::truthy(photo.at("file_id"))) {
            let (value, source) = self.attachment(&js::string(largest.at("file_id")), &json!("photo.jpg"), "image/jpeg", largest.at("file_size"));
            attachments.push(value);
            sources.push(source);
        }

        let names: Vec<String> = [from.at("first_name"), from.at("last_name")].into_iter().filter(|name| json::truthy(name)).map(js::string).collect();
        let joined = js::trim(&names.join(" ")).to_owned();
        let display = if !joined.is_empty() {
            joined
        } else {
            first_of(&[from.at("username")], &if from.at("id").is_null() { "Telegram user".to_owned() } else { js::string(from.at("id")) })
        };
        let mut sender = json!({
            "id": if from.at("id").is_null() { js::string(chat.at("id")) } else { js::string(from.at("id")) },
            "display": display,
        });
        if is_bot {
            sender["isBot"] = json!(true);
        }
        if let Some(username) = from.filled("username") {
            sender["username"] = json!(username);
        }
        let mut raw = json!({"channel": "telegram", "conversationId": js::string(chat.at("id"))});
        if let Some(thread) = thread {
            raw["threadId"] = json!(thread);
        }
        raw["sender"] = sender;
        raw["isDirect"] = json!(is_direct);
        raw["mentionsBot"] = json!(mentions_bot);
        if is_self {
            raw["isSelf"] = json!(true);
        }
        raw["text"] = json!(text);
        raw["attachments"] = Value::Array(attachments);
        raw["receivedAt"] = json::number(if json::truthy(msg.at("date")) { js::to_number(msg.at("date")) * 1000.0 } else { now_ms() as f64 });
        Some(Event { raw, sources })
    }

    /// Asks for updates until the connection stops.
    async fn poll(self: Arc<Self>, ctx: StartContext, cancel: CancellationToken) {
        let (token, username) = {
            let bot = self.bot.lock();
            (bot.token.clone(), bot.username.clone())
        };
        let connected = if username.is_empty() { "Long polling connected".to_owned() } else { format!("Long polling (@{username})") };
        let (mut attempt, mut degraded, mut offset) = (0u32, false, 0i64);
        while !cancel.is_cancelled() {
            let body = json!({"offset": offset, "timeout": self.poll_secs, "allowed_updates": ["message"]});
            match self.api("getUpdates", &token, body, Some(&cancel), Duration::from_secs(self.poll_secs + 30)).await {
                Ok(updates) => {
                    if degraded {
                        degraded = false;
                        attempt = 0;
                        (ctx.on_status)(Status::new("connected", connected.clone()));
                    }
                    for update in updates.as_array().map(Vec::as_slice).unwrap_or_default() {
                        if let Some(id) = update.at("update_id").as_i64() {
                            offset = offset.max(id + 1);
                        }
                        if let Some(event) = self.normalize(update) {
                            (ctx.on_message)(event).await;
                        }
                    }
                }
                Err(Failure::Aborted) => break,
                Err(Failure::Failed { error, retry_after_ms }) => {
                    if cancel.is_cancelled() {
                        break;
                    }
                    if crate::adapter::is_auth_error(&error) {
                        (ctx.on_status)(Status::new("auth_error", error.message()));
                        break;
                    }
                    degraded = true;
                    let delay = match retry_after_ms {
                        Some(ms) => self.max_ms.min(ms),
                        None => backoff(self.base_ms, self.max_ms, attempt),
                    };
                    attempt += 1;
                    let said = if error.message().is_empty() { "Poll failed" } else { error.message() };
                    (ctx.on_status)(Status::new("reconnecting", format!("{} (retrying in {delay}ms)", redact(said, &token))));
                    if cancelled_during(&cancel, delay).await {
                        break;
                    }
                }
            }
        }
    }
}

#[async_trait]
impl Adapter for Telegram {
    fn capabilities(&self) -> Capabilities {
        Capabilities { max_length: 4000, markdown_flavor: "telegram_html", threads: true, files: true, typing: true, read_receipts: false, tier: None }
    }

    async fn start(&self, ctx: StartContext) -> Result<()> {
        let shared = &self.0;
        let token = ctx.secrets.get("botToken");
        if token.is_empty() {
            return Err(auth_error("Telegram requires a BotFather bot token."));
        }
        let me = shared.call("getMe", &token, json!({})).await?;
        let username = if json::truthy(me.at("username")) { js::string(me.at("username")) } else { String::new() };
        {
            let mut bot = shared.bot.lock();
            bot.token = token;
            bot.id = if json::truthy(me.at("id")) { js::to_number(me.at("id")) } else { 0.0 };
            bot.username = username.clone();
        }
        (ctx.on_status)(Status::new(
            "connected",
            if username.is_empty() { "Long polling connected".to_owned() } else { format!("Long polling (@{username})") },
        ));
        let cancel = ctx.cancel.child_token();
        let task = tokio::spawn(shared.clone().poll(ctx, cancel.clone()));
        *shared.live.lock() = Some(Live { cancel, task: Some(task) });
        Ok(())
    }

    async fn stop(&self) {
        let live = self.0.live.lock().take();
        if let Some(mut live) = live {
            live.cancel.cancel();
            if let Some(task) = live.task.take() {
                let _ = task.await;
            }
        }
    }

    async fn send(&self, to: &Outgoing) -> Result<Delivery> {
        let token = self.0.bot.lock().token.clone();
        if token.is_empty() {
            return Err(auth_error("Telegram bot token is not configured."));
        }
        let extra = thread_fields(to.thread_id.as_deref());
        let build = |parse: bool| {
            let mut body = json!({"chat_id": to.conversation_id, "text": to.text});
            if parse {
                body["parse_mode"] = json!("HTML");
            }
            for (key, value) in &extra {
                body[*key] = value.clone();
            }
            body
        };
        let sent = match self.0.call("sendMessage", &token, build(true)).await {
            Ok(sent) => sent,
            Err(error) if error.message().to_lowercase().contains("can't parse entities") => self.0.call("sendMessage", &token, build(false)).await?,
            Err(error) => return Err(error),
        };
        Ok(Delivery { id: text_of(sent.at("message_id")), ..Delivery::default() })
    }

    fn can_type(&self) -> bool {
        true
    }

    async fn typing(&self, at: &Place) -> Result<()> {
        let token = self.0.bot.lock().token.clone();
        if token.is_empty() {
            return Ok(());
        }
        let mut body = json!({"chat_id": at.conversation_id, "action": "typing"});
        if let Some(topic) = at.thread_id.as_deref().and_then(|thread| thread.strip_prefix("topic:")) {
            body["message_thread_id"] = json::number(js::parse_number(topic));
        }
        self.0.call("sendChatAction", &token, body).await.map(|_| ())
    }

    async fn test(&self, _connection: &Value, secrets: &Secrets, _node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        let token = {
            let given = secrets.get("botToken");
            if given.is_empty() { self.0.bot.lock().token.clone() } else { given }
        };
        if token.is_empty() {
            return Ok(failed("Missing Telegram botToken."));
        }
        Ok(match self.0.call("getMe", &token, json!({})).await {
            Ok(me) => {
                Tested { ok: true, state: None, detail: format!("Connected as @{}", first_of(&[me.at("username"), me.at("id")], "undefined")), imsg: None }
            }
            Err(error) => failed(redact(if error.message().is_empty() { "Telegram test failed." } else { error.message() }, &token)),
        })
    }

    async fn handle_webhook(&self, request: &WebhookRequest) -> Option<WebhookOutcome> {
        let body = if request.raw_body.is_empty() { "{}" } else { request.raw_body.as_str() };
        let Ok(update) = serde_json::from_str::<Value>(body) else {
            return Some(WebhookOutcome { status: 400, body: json!({"error": "Invalid JSON"}), events: Vec::new() });
        };
        let event = self.0.normalize(&update);
        Some(WebhookOutcome { status: 200, body: ok_body(), events: event.into_iter().collect() })
    }
}
