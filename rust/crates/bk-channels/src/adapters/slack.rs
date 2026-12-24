//! Slack through Socket Mode: an outbound WebSocket, so no public address is needed.
//!
//! Follows desktop/desktop/channels/adapters/slack.mjs. The credentials are the bot token
//! (`xoxb-…`) and the app-level token (`xapp-…`); both come from the vault and live only in memory.
//! `handle_webhook` is there for Slack's Events API through the Link's `webhooks/<routeId>` route.

use std::{
    collections::{HashSet, VecDeque},
    sync::Arc,
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Json, Result, Value, js, json, now_ms};
use futures_util::SinkExt as _;
use parking_lot::Mutex;
use tokio::task::JoinHandle;
use tokio_tungstenite::{connect_async, tungstenite::Message};
use tokio_util::sync::CancellationToken;

use super::{Frame, Socket, cancelled_during, failed, first_of, http_client, next_frame, ok_body, socket_error, text_of};
use crate::{
    adapter::{
        Adapter, Capabilities, Delivery, Event, NodeBridge, Outgoing, Secrets, StartContext, Status, Tested, WebhookOutcome, WebhookRequest, auth_error,
        backoff, is_auth_error,
    },
    types::Source,
};

const API_BASE: &str = "https://slack.com/api";
const AUTH_ERROR_CODES: [&str; 7] = ["invalid_auth", "not_authed", "token_revoked", "token_expired", "account_inactive", "missing_scope", "invalid_token"];
/// How many event ids are remembered, to drop the ones Slack sends twice.
const SEEN: usize = 500;

/// How the adapter is set up: where Slack is, and how fast it tries again.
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

#[derive(Default)]
struct Creds {
    bot_token: String,
    app_token: String,
    bot_user_id: String,
    bot_id: String,
}

#[derive(Default)]
struct Seen {
    order: VecDeque<String>,
    set: HashSet<String>,
}

impl Seen {
    /// Whether this id was seen already; remembers it if not.
    fn remember(&mut self, id: &str) -> bool {
        if id.is_empty() {
            return false;
        }
        if self.set.contains(id) {
            return true;
        }
        self.set.insert(id.to_owned());
        self.order.push_back(id.to_owned());
        if self.set.len() > SEEN
            && let Some(oldest) = self.order.pop_front()
        {
            self.set.remove(&oldest);
        }
        false
    }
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
    creds: Mutex<Creds>,
    seen: Mutex<Seen>,
    live: Mutex<Option<Live>>,
}

/// The Slack adapter of one connection.
pub struct Slack(Arc<Shared>);

impl Slack {
    pub fn new(options: Options) -> Self {
        let base_ms = options.base_backoff_ms.max(10);
        Self(Arc::new(Shared {
            api_base: options.api_base.trim_end_matches('/').to_owned(),
            base_ms,
            max_ms: options.max_backoff_ms.max(base_ms),
            client: http_client(Duration::from_secs(60)),
            creds: Mutex::default(),
            seen: Mutex::default(),
            live: Mutex::new(None),
        }))
    }
}

/// `text` without `<@bot>` (and the white space after it).
fn strip_bot_mention(text: &str, bot_user_id: &str) -> String {
    if bot_user_id.is_empty() {
        return js::trim(text).to_owned();
    }
    let needle = format!("<@{bot_user_id}>");
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(&needle) {
        out.push_str(&rest[..at]);
        rest = js::trim_start(&rest[at + needle.len()..]);
    }
    out.push_str(rest);
    js::trim(&out).to_owned()
}

impl Shared {
    async fn api(&self, method: &str, token: &str, body: Value) -> Result<Value> {
        let sent = self
            .client
            .post(format!("{}/{method}", self.api_base))
            .bearer_auth(token)
            .header("Content-Type", "application/json; charset=utf-8")
            .body(body.to_string())
            .send()
            .await
            .map_err(|_| bk_base::Error::new(format!("Slack API {method} could not be reached.")))?;
        let status = sent.status().as_u16();
        if status == 401 || status == 403 {
            return Err(auth_error(format!("Slack API {method} rejected credentials (HTTP {status}).")));
        }
        let data: Value =
            sent.json().await.map_err(|_| bk_base::Error::new(format!("Slack API {method} returned a response that isn't JSON (HTTP {status}).")))?;
        if !json::truthy(data.at("ok")) {
            let code = if json::truthy(data.at("error")) { js::string(data.at("error")) } else { format!("http_{status}") };
            if AUTH_ERROR_CODES.contains(&code.to_lowercase().as_str()) {
                return Err(auth_error(format!("Slack authentication error ({code}).")));
            }
            return Err(bk_base::Error::new(format!("Slack API {method} failed: {code}")));
        }
        Ok(data)
    }

    /// A Slack event as the manager's event, or nothing for what isn't a message to act on.
    fn normalize(&self, ev: &Value, event_id: &str) -> Option<Event> {
        let kind = ev.text("type")?;
        if kind != "message" && kind != "app_mention" {
            return None;
        }
        // Edits, deletions and joins are noise; ordinary messages, files and other bots' messages pass.
        let subtype = ev.at("subtype");
        if json::truthy(subtype) && subtype.as_str() != Some("file_share") && subtype.as_str() != Some("bot_message") {
            return None;
        }
        let (bot_user_id, bot_id, bot_token) = {
            let creds = self.creds.lock();
            (creds.bot_user_id.clone(), creds.bot_id.clone(), creds.bot_token.clone())
        };
        {
            let mut seen = self.seen.lock();
            if !event_id.is_empty() && seen.remember(event_id) {
                return None;
            }
            // The mention and the message of the same post share a channel and a time.
            let (channel, ts) = (ev.at("channel"), ev.at("ts"));
            if json::truthy(channel) && json::truthy(ts) && seen.remember(&format!("{}:{}", js::string(channel), js::string(ts))) {
                return None;
            }
        }
        let user = ev.at("user");
        let is_self = (!bot_user_id.is_empty() && user.as_str() == Some(bot_user_id.as_str()))
            || (!bot_id.is_empty() && ev.at("bot_id").as_str() == Some(bot_id.as_str()));
        let is_bot = json::truthy(ev.at("bot_id")) || subtype.as_str() == Some("bot_message");
        let channel_id = text_of(ev.at("channel"));
        let channel_type = ev.text("channel_type");
        let is_direct = channel_type == Some("im") || channel_type == Some("mpim") || channel_id.starts_with('D');
        let raw_text = text_of(ev.at("text"));
        let mentions_bot = kind == "app_mention" || (!bot_user_id.is_empty() && raw_text.contains(&format!("<@{bot_user_id}>")));
        let text = if mentions_bot { strip_bot_mention(&raw_text, &bot_user_id) } else { raw_text };
        // A thread stays a thread; in a group, the post that triggered the bot starts one.
        let thread = if json::truthy(ev.at("thread_ts")) {
            Some(js::string(ev.at("thread_ts")))
        } else if !is_direct && json::truthy(ev.at("ts")) {
            Some(js::string(ev.at("ts")))
        } else {
            None
        };

        let mut attachments = Vec::new();
        let mut sources = Vec::new();
        for file in ev.list("files") {
            let url = [file.at("url_private_download"), file.at("url_private")].into_iter().find(|url| json::truthy(url)).map(js::string).unwrap_or_default();
            let size = js::to_number(file.at("size"));
            attachments.push(json!({
                "name": first_of(&[file.at("name"), file.at("title")], "attachment"),
                "contentType": first_of(&[file.at("mimetype")], "application/octet-stream").to_lowercase(),
                "size": json::number(if size.is_finite() && size != 0.0 { size } else { 0.0 }),
            }));
            sources.push(if url.is_empty() {
                Source::None
            } else {
                let (client, token) = (self.client.clone(), bot_token.clone());
                Source::Fetch(Arc::new(move |limit| {
                    let (client, token, url) = (client.clone(), token.clone(), url.clone());
                    Box::pin(async move { download(&client, &url, Some(&token), limit, "Slack").await })
                }))
            });
        }

        let ts = if json::truthy(ev.at("ts")) { js::round(js::to_number(ev.at("ts")) * 1000.0) } else { now_ms() as f64 };
        let mut sender = json!({
            "id": first_of(&[ev.at("user"), ev.at("bot_id")], "unknown"),
            "display": first_of(&[ev.at("user_profile").at("display_name"), ev.at("user_profile").at("real_name"), ev.at("username"), ev.at("user")], "Slack user"),
        });
        if is_bot {
            sender["isBot"] = json!(true);
        }
        let mut raw = json!({"channel": "slack", "conversationId": channel_id});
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
        raw["receivedAt"] = json::number(if ts.is_finite() && ts > 0.0 { ts } else { now_ms() as f64 });
        Some(Event { raw, sources })
    }

    /// Opens a socket and waits for Slack's hello.
    async fn establish(&self, ctx: &StartContext, cancel: &CancellationToken, team: &str) -> Result<Socket> {
        let app_token = self.creds.lock().app_token.clone();
        let opened = self.api("apps.connections.open", &app_token, json!({})).await?;
        let url = first_of(&[opened.at("url")], "");
        if url.is_empty() {
            return Err(bk_base::Error::new("Slack apps.connections.open returned no WebSocket URL."));
        }
        let (mut socket, _) = connect_async(url.as_str()).await.map_err(|_| socket_error("Slack"))?;
        loop {
            let frame = tokio::select! {
                () = cancel.cancelled() => {
                    let _ = socket.close(None).await;
                    return Err(bk_base::Error::new("Slack WebSocket closed before hello."));
                }
                frame = next_frame(&mut socket) => frame,
            };
            let Frame::Text(text) = frame else { return Err(bk_base::Error::new("Slack WebSocket closed before hello.")) };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
            acknowledge(&mut socket, &frame).await;
            match frame.text("type") {
                Some("hello") => {
                    (ctx.on_status)(Status::new(
                        "connected",
                        if team.is_empty() { "Socket Mode connected".to_owned() } else { format!("Socket Mode ({team})") },
                    ));
                    return Ok(socket);
                }
                Some("disconnect") => {
                    let _ = socket.close(None).await;
                    return Err(bk_base::Error::new("Slack WebSocket closed before hello."));
                }
                _ => {}
            }
        }
    }

    /// Reads a connected socket until it closes. True when Slack asked for a refresh.
    async fn pump(self: &Arc<Self>, ctx: &StartContext, cancel: &CancellationToken, mut socket: Socket) -> Option<bool> {
        loop {
            let frame = tokio::select! {
                () = cancel.cancelled() => {
                    let _ = socket.close(None).await;
                    return None;
                }
                frame = next_frame(&mut socket) => frame,
            };
            let Frame::Text(text) = frame else { return Some(false) };
            let Ok(frame) = serde_json::from_str::<Value>(&text) else { continue };
            acknowledge(&mut socket, &frame).await;
            match frame.text("type") {
                Some("disconnect") => {
                    let _ = socket.close(None).await;
                    return Some(true);
                }
                Some("events_api") if json::truthy(frame.at("payload").at("event")) => {
                    let event_id = text_of(frame.at("payload").at("event_id"));
                    if let Some(event) = self.normalize(frame.at("payload").at("event"), &event_id) {
                        tokio::spawn((ctx.on_message)(event));
                    }
                }
                _ => {}
            }
        }
    }

    /// Keeps the connection up: reads, and when it closes, connects again with a growing pause.
    async fn supervise(self: Arc<Self>, ctx: StartContext, cancel: CancellationToken, team: String, first: Socket) {
        let mut socket = first;
        let mut attempt = 0u32;
        loop {
            let Some(refresh) = self.pump(&ctx, &cancel, socket).await else { return };
            let mut reason = if refresh { "Slack requested socket refresh".to_owned() } else { "Socket Mode disconnected".to_owned() };
            let mut immediate = refresh;
            socket = loop {
                if cancel.is_cancelled() {
                    return;
                }
                let delay = if immediate { 0 } else { backoff(self.base_ms, self.max_ms, attempt) };
                attempt = if immediate { 0 } else { attempt + 1 };
                (ctx.on_status)(Status::new(
                    "reconnecting",
                    if reason.is_empty() { format!("Reconnecting in {delay}ms") } else { format!("{reason} (retrying in {delay}ms)") },
                ));
                if cancelled_during(&cancel, delay).await {
                    return;
                }
                match self.establish(&ctx, &cancel, &team).await {
                    Ok(socket) => {
                        attempt = 0;
                        break socket;
                    }
                    Err(_) if cancel.is_cancelled() => return,
                    Err(error) if is_auth_error(&error) => {
                        (ctx.on_status)(Status::new("auth_error", error.message()));
                        return;
                    }
                    Err(error) => {
                        reason = if error.message().is_empty() { "Socket Mode reconnect failed".to_owned() } else { error.message().to_owned() };
                        immediate = false;
                    }
                }
            };
        }
    }
}

/// Slack wants each envelope answered with its id.
async fn acknowledge(socket: &mut Socket, frame: &Value) {
    if json::truthy(frame.at("envelope_id")) {
        let _ = socket.send(Message::text(json!({"envelope_id": frame.at("envelope_id")}).to_string())).await;
    }
}

/// The bytes of a file a person sent, at most `limit`. The token goes only to the channel's own host.
pub(crate) async fn download(client: &reqwest::Client, url: &str, token: Option<&str>, limit: u64, what: &str) -> Result<Vec<u8>> {
    let mut request = client.get(url);
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    let mut response = request.send().await.map_err(|_| bk_base::Error::new(format!("Failed to download {what} attachment.")))?;
    if !response.status().is_success() {
        return Err(bk_base::Error::new(format!("Failed to download {what} attachment (HTTP {}).", response.status().as_u16())));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| bk_base::Error::new(format!("Failed to download {what} attachment.")))? {
        bytes.extend_from_slice(&chunk);
        if bytes.len() as u64 > limit {
            break;
        }
    }
    Ok(bytes)
}

#[async_trait]
impl Adapter for Slack {
    fn capabilities(&self) -> Capabilities {
        Capabilities { max_length: 3900, markdown_flavor: "slack_mrkdwn", threads: true, files: true, typing: false, read_receipts: false, tier: None }
    }

    async fn start(&self, ctx: StartContext) -> Result<()> {
        let shared = &self.0;
        let (bot_token, app_token) = (ctx.secrets.get("botToken"), ctx.secrets.get("appToken"));
        if bot_token.is_empty() || app_token.is_empty() {
            return Err(auth_error("Slack requires both a bot token (xoxb-...) and an app-level token (xapp-...)."));
        }
        let auth = shared.api("auth.test", &bot_token, json!({})).await?;
        {
            let mut creds = shared.creds.lock();
            creds.bot_token = bot_token;
            creds.app_token = app_token;
            creds.bot_user_id = text_of(auth.at("user_id"));
            creds.bot_id = text_of(auth.at("bot_id"));
        }
        let team = if json::truthy(auth.at("team")) { js::string(auth.at("team")) } else { String::new() };
        let cancel = ctx.cancel.child_token();
        let first = shared.establish(&ctx, &cancel, &team).await?;
        let task = tokio::spawn(shared.clone().supervise(ctx, cancel.clone(), team, first));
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
        let token = self.0.creds.lock().bot_token.clone();
        if token.is_empty() {
            return Err(auth_error("Slack bot token is not configured."));
        }
        let mut payload = json!({"channel": to.conversation_id, "text": to.text, "mrkdwn": true});
        if let Some(thread) = to.thread_id.as_ref().filter(|thread| !thread.is_empty()) {
            payload["thread_ts"] = json!(thread);
        }
        let sent = self.0.api("chat.postMessage", &token, payload).await?;
        Ok(Delivery { id: first_of(&[sent.at("ts")], ""), ..Delivery::default() })
    }

    async fn test(&self, _connection: &Value, secrets: &Secrets, _node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        let (own_bot, own_app) = {
            let creds = self.0.creds.lock();
            (creds.bot_token.clone(), creds.app_token.clone())
        };
        let pick = |given: String, own: String| if given.is_empty() { own } else { given };
        let (bot, app) = (pick(secrets.get("botToken"), own_bot), pick(secrets.get("appToken"), own_app));
        if bot.is_empty() || app.is_empty() {
            return Ok(failed("Missing Slack botToken or appToken."));
        }
        let result = async {
            let auth = self.0.api("auth.test", &bot, json!({})).await?;
            self.0.api("apps.connections.open", &app, json!({})).await?;
            Ok::<_, bk_base::Error>(auth)
        }
        .await;
        Ok(match result {
            Ok(auth) => {
                let who = first_of(&[auth.at("user"), auth.at("user_id")], "undefined");
                Tested { ok: true, state: None, detail: format!("Connected as @{who} in {}", first_of(&[auth.at("team")], "Slack")), imsg: None }
            }
            Err(error) => failed(if error.message().is_empty() { "Slack connection test failed." } else { error.message() }),
        })
    }

    async fn handle_webhook(&self, request: &WebhookRequest) -> Option<WebhookOutcome> {
        let body = if request.raw_body.is_empty() { "{}" } else { request.raw_body.as_str() };
        let Ok(body) = serde_json::from_str::<Value>(body) else {
            return Some(WebhookOutcome { status: 400, body: json!({"error": "Invalid JSON"}), events: Vec::new() });
        };
        if body.text("type") == Some("url_verification") && body.at("challenge").is_string() {
            return Some(WebhookOutcome { status: 200, body: json!({"challenge": body.at("challenge")}), events: Vec::new() });
        }
        if body.text("type") == Some("event_callback") && json::truthy(body.at("event")) {
            let event = self.0.normalize(body.at("event"), &text_of(body.at("event_id")));
            return Some(WebhookOutcome { status: 200, body: ok_body(), events: event.into_iter().collect() });
        }
        Some(WebhookOutcome { status: 200, body: ok_body(), events: Vec::new() })
    }
}
