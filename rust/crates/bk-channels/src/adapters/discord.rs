//! Discord through the Gateway (v10): an outbound WebSocket, so no public address is needed.
//!
//! Follows desktop/desktop/channels/adapters/discord.mjs. It asks for the Message Content intent
//! (guilds, guild messages, direct messages and message content: 37377). The bot token comes from
//! the vault and lives only in memory.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use futures_util::SinkExt as _;
use parking_lot::Mutex;
use tokio::{
    sync::oneshot,
    task::JoinHandle,
    time::{Instant, MissedTickBehavior, interval_at},
};
use tokio_tungstenite::tungstenite::{Message, protocol::CloseFrame, protocol::frame::coding::CloseCode};
use tokio_util::sync::CancellationToken;

use super::{Frame, Socket, cancelled_during, failed, first_of, http_client, next_frame, ok_body, slack::download, socket_error, text_of};
use crate::{
    adapter::{
        Adapter, Capabilities, Delivery, Event, NodeBridge, Outgoing, Place, Secrets, StartContext, Status, Tested, WebhookOutcome, WebhookRequest, auth_error,
        backoff, is_auth_error,
    },
    types::Source,
};

const API_BASE: &str = "https://discord.com/api/v10";
/// GUILDS (1<<0) | GUILD_MESSAGES (1<<9) | DIRECT_MESSAGES (1<<12) | MESSAGE_CONTENT (1<<15).
pub const INTENTS: u32 = (1 << 0) | (1 << 9) | (1 << 12) | (1 << 15);

/// The close codes that no new attempt would fix, with what a person is told.
const FATAL_CLOSE_CODES: [(u16, &str); 6] = [
    (4004, "Discord authentication failed: check your bot token."),
    (4010, "Discord Gateway rejected shard configuration."),
    (4011, "Discord Gateway requires sharding for this bot."),
    (4012, "Discord Gateway API version is invalid."),
    (4013, "Discord Gateway rejected intents."),
    (4014, "Disallowed intent: enable Message Content Intent in the Discord Developer Portal."),
];

/// How the adapter is set up: where Discord is, and how fast it tries again.
#[derive(Clone, Debug)]
pub struct Options {
    pub api_base: String,
    pub base_backoff_ms: u64,
    pub max_backoff_ms: u64,
}

impl Default for Options {
    fn default() -> Self {
        Self { api_base: API_BASE.into(), base_backoff_ms: 1000, max_backoff_ms: 30_000 }
    }
}

/// What the Gateway session knows between sockets, so a drop can resume.
#[derive(Default)]
struct Session {
    token: String,
    bot_user_id: String,
    bot_username: String,
    last_seq: Value,
    session_id: String,
    resume_url: String,
    gateway_url: String,
}

struct Live {
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

struct Shared {
    api_base: String,
    base_ms: u64,
    max_ms: u64,
    client: reqwest::Client,
    session: Mutex<Session>,
    live: Mutex<Option<Live>>,
}

/// The Discord adapter of one connection.
pub struct Discord(Arc<Shared>);

impl Discord {
    pub fn new(options: Options) -> Self {
        let base_ms = options.base_backoff_ms.max(10);
        Self(Arc::new(Shared {
            api_base: options.api_base.trim_end_matches('/').to_owned(),
            base_ms,
            max_ms: options.max_backoff_ms.max(base_ms),
            client: http_client(Duration::from_secs(60)),
            session: Mutex::default(),
            live: Mutex::new(None),
        }))
    }
}

/// `text` without the mentions of the bot (and the white space after each), trimmed.
fn strip_mention(text: &str, bot_user_id: &str) -> String {
    if bot_user_id.is_empty() {
        return js::trim(text).to_owned();
    }
    let (plain, nick) = (format!("<@{bot_user_id}>"), format!("<@!{bot_user_id}>"));
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    loop {
        let found = [plain.as_str(), nick.as_str()].iter().filter_map(|needle| rest.find(needle).map(|at| (at, needle.len()))).min();
        let Some((at, len)) = found else { break };
        out.push_str(&rest[..at]);
        rest = js::trim_start(&rest[at + len..]);
    }
    out.push_str(rest);
    js::trim(&out).to_owned()
}

/// How one socket ended.
enum Ended {
    Cancelled,
    /// It ended before the Gateway said the session is ready.
    Failed(Error),
    /// It ended after: the code the close carried.
    Closed(u16),
    /// A close that a new attempt can't fix. The status says why.
    Fatal,
}

impl Shared {
    async fn api(&self, method: &str, path: &str, token: &str, body: Option<Value>) -> Result<Value> {
        let verb = if method == "GET" { reqwest::Method::GET } else { reqwest::Method::POST };
        let mut request = self
            .client
            .request(verb, format!("{}{path}", self.api_base))
            .header("Authorization", format!("Bot {token}"))
            .header("Content-Type", "application/json");
        if let Some(body) = body {
            request = request.body(body.to_string());
        }
        let response = request.send().await.map_err(|_| Error::new(format!("Discord API {method} {path} could not be reached.")))?;
        let status = response.status();
        if status.as_u16() == 401 || status.as_u16() == 403 {
            return Err(auth_error(format!("Discord API {path} rejected credentials (HTTP {}).", status.as_u16())));
        }
        if status.as_u16() == 204 {
            return Ok(Value::Null);
        }
        let data = response.json::<Value>().await.unwrap_or(Value::Null);
        if !status.is_success() {
            let message = if json::truthy(data.at("message")) { js::string(data.at("message")) } else { format!("HTTP {}", status.as_u16()) };
            return Err(Error::new(format!("Discord API {method} {path} failed: {message}")));
        }
        Ok(data)
    }

    fn normalize(&self, d: &Value) -> Option<Event> {
        if !json::truthy(d.at("channel_id")) {
            return None;
        }
        let bot_user_id = self.session.lock().bot_user_id.clone();
        let author = d.at("author");
        let is_direct = !json::truthy(d.at("guild_id"));
        let is_self = !bot_user_id.is_empty() && author.text("id") == Some(bot_user_id.as_str());
        let is_bot = json::truthy(author.at("bot"));
        let raw_text = text_of(d.at("content"));
        let in_list = d.list("mentions").iter().any(|mention| mention.text("id") == Some(bot_user_id.as_str()));
        let in_text = !bot_user_id.is_empty() && (raw_text.contains(&format!("<@{bot_user_id}>")) || raw_text.contains(&format!("<@!{bot_user_id}>")));
        let replied_to_bot = !bot_user_id.is_empty() && d.at("referenced_message").at("author").text("id") == Some(bot_user_id.as_str());
        let mentions_bot = in_list || in_text || replied_to_bot;
        let text = if mentions_bot { strip_mention(&raw_text, &bot_user_id) } else { raw_text };
        let thread = (!is_direct && json::truthy(d.at("id"))).then(|| format!("reply:{}", js::string(d.at("id"))));

        let mut attachments = Vec::new();
        let mut sources = Vec::new();
        for att in d.list("attachments") {
            let size = js::to_number(att.at("size"));
            let kind = first_of(&[att.at("content_type")], "application/octet-stream");
            attachments.push(json!({
                "name": first_of(&[att.at("filename")], "attachment"),
                "contentType": js::trim(kind.split(';').next().unwrap_or_default()).to_lowercase(),
                "size": json::number(if size.is_finite() { size } else { 0.0 }),
            }));
            sources.push(if json::truthy(att.at("url")) {
                let (client, url) = (self.client.clone(), js::string(att.at("url")));
                Source::Fetch(Arc::new(move |limit| {
                    let (client, url) = (client.clone(), url.clone());
                    Box::pin(async move { download(&client, &url, None, limit, "Discord").await })
                }))
            } else {
                Source::None
            });
        }

        let parsed =
            if json::truthy(d.at("timestamp")) { bk_base::time::parse(&js::string(d.at("timestamp"))).map(|ms| ms as f64) } else { Some(now_ms() as f64) };
        let mut sender = json!({
            "id": first_of(&[author.at("id")], "unknown"),
            "display": first_of(&[author.at("global_name"), author.at("username"), author.at("id")], "Discord user"),
        });
        if is_bot {
            sender["isBot"] = json!(true);
        }
        // A webhook writes under whatever name it is given: only an account's username says who it is.
        if let Some(username) = author.filled("username").filter(|_| !json::truthy(d.at("webhook_id"))) {
            sender["username"] = json!(username);
        }
        let mut raw = json!({"channel": "discord", "conversationId": js::string(d.at("channel_id"))});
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
        raw["receivedAt"] = json::number(parsed.unwrap_or(now_ms() as f64));
        Some(Event { raw, sources })
    }

    fn forget_session(&self) {
        let mut session = self.session.lock();
        session.session_id.clear();
        session.resume_url.clear();
        session.last_seq = Value::Null;
    }

    /// One socket, from its connection to its end. `ready` hears when the session is up, or why it never was.
    async fn socket(
        self: &Arc<Self>,
        ctx: &StartContext,
        cancel: &CancellationToken,
        attempt: &mut u32,
        ready: &mut Option<oneshot::Sender<Result<()>>>,
    ) -> Ended {
        let url = {
            let session = self.session.lock();
            let base = if !session.session_id.is_empty() && !session.resume_url.is_empty() { &session.resume_url } else { &session.gateway_url };
            format!("{}/?v=10&encoding=json", base.trim_end_matches('/'))
        };
        let mut socket: Socket = match bk_trust::websocket(url.as_str()).await {
            Ok((socket, _)) => socket,
            Err(_) => return Ended::Failed(socket_error("Discord")),
        };
        let mut ready_seen = false;
        let mut beat: Option<tokio::time::Interval> = None;
        let ended = loop {
            let tick = async {
                match beat.as_mut() {
                    Some(beat) => {
                        beat.tick().await;
                    }
                    None => std::future::pending::<()>().await,
                }
            };
            let frame = tokio::select! {
                () = cancel.cancelled() => {
                    let _ = socket.close(None).await;
                    return Ended::Cancelled;
                }
                () = tick => {
                    let seq = self.session.lock().last_seq.clone();
                    let _ = socket.send(Message::text(json!({"op": 1, "d": seq}).to_string())).await;
                    continue;
                }
                frame = next_frame(&mut socket) => frame,
            };
            let text = match frame {
                Frame::Text(text) => text,
                Frame::Closed(code) => break code.unwrap_or(1006),
            };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
            if !frame.at("s").is_null() {
                self.session.lock().last_seq = frame.at("s").clone();
            }
            match frame.whole("op") {
                Some(10) => {
                    // HELLO: start the heartbeat, then identify or resume.
                    let every = js::to_number(frame.at("d").at("heartbeat_interval"));
                    let every = if every.is_finite() && every != 0.0 { every } else { 41_250.0 };
                    let every = Duration::from_millis(every.max(50.0) as u64);
                    let mut timer = interval_at(Instant::now() + every, every);
                    timer.set_missed_tick_behavior(MissedTickBehavior::Delay);
                    beat = Some(timer);
                    let hello = {
                        let session = self.session.lock();
                        if !session.session_id.is_empty() && !session.last_seq.is_null() {
                            json!({"op": 6, "d": {"token": session.token, "session_id": session.session_id, "seq": session.last_seq}})
                        } else {
                            let os = match std::env::consts::OS {
                                "macos" => "darwin",
                                "windows" => "win32",
                                other => other,
                            };
                            json!({"op": 2, "d": {"token": session.token, "intents": INTENTS, "properties": {"os": os, "browser": "botkins", "device": "botkins"}}})
                        }
                    };
                    let _ = socket.send(Message::text(hello.to_string())).await;
                }
                Some(1) => {
                    let seq = self.session.lock().last_seq.clone();
                    let _ = socket.send(Message::text(json!({"op": 1, "d": seq}).to_string())).await;
                }
                Some(7) => break close_with(&mut socket, "reconnect").await,
                Some(9) => {
                    if !json::truthy(frame.at("d")) {
                        self.forget_session();
                    }
                    break close_with(&mut socket, "invalid_session").await;
                }
                Some(0) => match frame.text("t") {
                    Some("READY") => {
                        let username = {
                            let mut session = self.session.lock();
                            session.bot_user_id = text_of(frame.at("d").at("user").at("id"));
                            session.bot_username = text_of(frame.at("d").at("user").at("username"));
                            session.session_id = text_of(frame.at("d").at("session_id"));
                            session.resume_url = text_of(frame.at("d").at("resume_url"));
                            session.bot_username.clone()
                        };
                        (ctx.on_status)(Status::new(
                            "connected",
                            if username.is_empty() { "Gateway connected".to_owned() } else { format!("Gateway (@{username})") },
                        ));
                        ready_seen = true;
                        *attempt = 0;
                        if let Some(ready) = ready.take() {
                            let _ = ready.send(Ok(()));
                        }
                    }
                    Some("RESUMED") => {
                        let username = self.session.lock().bot_username.clone();
                        (ctx.on_status)(Status::new(
                            "connected",
                            if username.is_empty() { "Gateway resumed".to_owned() } else { format!("Gateway resumed (@{username})") },
                        ));
                        ready_seen = true;
                        *attempt = 0;
                        if let Some(ready) = ready.take() {
                            let _ = ready.send(Ok(()));
                        }
                    }
                    Some("MESSAGE_CREATE") => {
                        if let Some(event) = self.normalize(frame.at("d")) {
                            tokio::spawn((ctx.on_message)(event));
                        }
                    }
                    _ => {}
                },
                _ => {}
            }
        };
        if let Some((_, words)) = FATAL_CLOSE_CODES.iter().find(|(code, _)| *code == ended) {
            (ctx.on_status)(Status::new("auth_error", *words));
            if !ready_seen {
                return Ended::Failed(auth_error(*words));
            }
            return Ended::Fatal;
        }
        if ready_seen {
            Ended::Closed(ended)
        } else {
            Ended::Failed(Error::new(format!(
                "Discord Gateway closed before READY (code {}).",
                if ended == 0 { "unknown".to_owned() } else { ended.to_string() }
            )))
        }
    }

    /// Connects, and connects again whenever the socket ends, with a growing pause.
    async fn supervise(self: Arc<Self>, ctx: StartContext, cancel: CancellationToken, mut ready: Option<oneshot::Sender<Result<()>>>) {
        let mut attempt = 0u32;
        let mut result = self.socket(&ctx, &cancel, &mut attempt, &mut ready).await;
        loop {
            let (reason, can_resume) = match result {
                Ended::Cancelled | Ended::Fatal => return,
                Ended::Failed(error) => {
                    if let Some(first) = ready.take() {
                        let _ = first.send(Err(error));
                        return;
                    }
                    if is_auth_error(&error) {
                        return;
                    }
                    (if error.message().is_empty() { "Discord Gateway reconnect failed".to_owned() } else { error.message().to_owned() }, false)
                }
                Ended::Closed(code) => {
                    let can_resume = !self.session.lock().session_id.is_empty();
                    (format!("Gateway closed ({})", if code == 0 { "disconnect".to_owned() } else { code.to_string() }), can_resume)
                }
            };
            if cancel.is_cancelled() {
                return;
            }
            if !can_resume {
                self.forget_session();
            }
            let delay = backoff(self.base_ms, self.max_ms, attempt);
            attempt += 1;
            (ctx.on_status)(Status::new("reconnecting", format!("{reason} (retrying in {delay}ms)")));
            if cancelled_during(&cancel, delay).await {
                return;
            }
            result = self.socket(&ctx, &cancel, &mut attempt, &mut ready).await;
        }
    }
}

/// Closes with the code 4000, which lets the session resume. Returns the code.
async fn close_with(socket: &mut Socket, why: &str) -> u16 {
    let _ = socket.close(Some(CloseFrame { code: CloseCode::Library(4000), reason: why.to_owned().into() })).await;
    4000
}

#[async_trait]
impl Adapter for Discord {
    fn capabilities(&self) -> Capabilities {
        Capabilities { max_length: 1950, markdown_flavor: "discord_markdown", threads: true, files: true, typing: true, read_receipts: false, tier: None }
    }

    async fn start(&self, ctx: StartContext) -> Result<()> {
        let shared = &self.0;
        let token = ctx.secrets.get("botToken");
        if token.is_empty() {
            return Err(auth_error("Discord requires a Bot Token."));
        }
        let gateway = shared.api("GET", "/gateway/bot", &token, None).await?;
        {
            let mut session = shared.session.lock();
            session.token = token;
            let url = if json::truthy(gateway.at("url")) { js::string(gateway.at("url")) } else { "wss://gateway.discord.gg".to_owned() };
            session.gateway_url = url.trim_end_matches('/').to_owned();
        }
        let cancel = ctx.cancel.child_token();
        let (ready, heard) = oneshot::channel();
        let task = tokio::spawn(shared.clone().supervise(ctx, cancel.clone(), Some(ready)));
        *shared.live.lock() = Some(Live { cancel, task: Some(task) });
        match heard.await {
            Ok(result) => result,
            Err(_) => Err(Error::new("Discord Gateway closed before READY (code unknown).")),
        }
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
        let token = self.0.session.lock().token.clone();
        if token.is_empty() {
            return Err(auth_error("Discord bot token is not configured."));
        }
        let reply = to.thread_id.as_deref().and_then(|thread| thread.strip_prefix("reply:")).unwrap_or_default();
        let mut payload = json!({"content": to.text, "allowed_mentions": {"replied_user": false}});
        if !reply.is_empty() {
            payload["message_reference"] = json!({"message_id": reply, "fail_if_not_exists": false});
        }
        let sent = self.0.api("POST", &format!("/channels/{}/messages", js::encode_component(&to.conversation_id)), &token, Some(payload)).await?;
        Ok(Delivery { id: first_of(&[sent.at("id")], ""), ..Delivery::default() })
    }

    fn can_type(&self) -> bool {
        true
    }

    async fn typing(&self, at: &Place) -> Result<()> {
        let token = self.0.session.lock().token.clone();
        if token.is_empty() {
            return Ok(());
        }
        self.0.api("POST", &format!("/channels/{}/typing", js::encode_component(&at.conversation_id)), &token, None).await.map(|_| ())
    }

    async fn test(&self, _connection: &Value, secrets: &Secrets, _node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        let token = {
            let given = secrets.get("botToken");
            if given.is_empty() { self.0.session.lock().token.clone() } else { given }
        };
        if token.is_empty() {
            return Ok(failed("Missing Discord botToken."));
        }
        let result = async {
            let me = self.0.api("GET", "/users/@me", &token, None).await?;
            self.0.api("GET", "/gateway/bot", &token, None).await?;
            Ok::<_, Error>(me)
        }
        .await;
        Ok(match result {
            Ok(me) => {
                Tested { ok: true, state: None, detail: format!("Connected as {}", first_of(&[me.at("username"), me.at("id")], "undefined")), imsg: None }
            }
            Err(error) => failed(if error.message().is_empty() { "Discord connection test failed." } else { error.message() }),
        })
    }

    async fn handle_webhook(&self, request: &WebhookRequest) -> Option<WebhookOutcome> {
        let body = if request.raw_body.is_empty() { "{}" } else { request.raw_body.as_str() };
        let Ok(body) = serde_json::from_str::<Value>(body) else {
            return Some(WebhookOutcome { status: 400, body: json!({"error": "Invalid JSON"}), events: Vec::new() });
        };
        let body = if body.whole("type") == Some(1) { json!({"type": 1}) } else { ok_body() };
        Some(WebhookOutcome { status: 200, body, events: Vec::new() })
    }
}
