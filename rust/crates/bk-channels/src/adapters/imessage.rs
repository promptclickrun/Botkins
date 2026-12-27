//! iMessage through the `imsg` program, on this Mac or on one of the owner's other Macs.
//!
//! Follows desktop/desktop/channels/adapters/imessage.mjs. Only on macOS: `imsg` reads
//! `~/Library/Messages/chat.db` and sends through AppleScript, so it needs Full Disk Access (to read)
//! and Automation of Messages (to send); when macOS asks, the connection says
//! "waiting for macOS permission". Nothing runs through a shell: the program gets an argument list.
//!
//! On a node (`nodeHostId`), the owner's encrypted peer link runs the same watch and send on that
//! Mac, through [`NodeBridge`].

use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    sync::LazyLock,
    time::Duration,
};

use async_trait::async_trait;
use bk_base::{Error, Json, Result, Value, js, json, now_ms};
use parking_lot::Mutex;
use regex::Regex;
use tokio::{
    io::{AsyncBufReadExt as _, AsyncReadExt as _, BufReader},
    process::Command,
    task::JoinHandle,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use super::{cancelled_during, first_of, text_of};
use crate::{
    adapter::{Adapter, Capabilities, Delivery, Event, NodeBridge, Outgoing, Place, Secrets, StartContext, Status, Tested, backoff},
    format::{format_for_channel, split_message},
    imsg::{IMSG_MISSING, Imsg, ImsgStatusCache, NO_DISK_ACCESS, System, option, supports, unknown_status},
};

/// The most an iMessage holds, and how it is written.
const MAX_LENGTH: usize = 4000;
/// How long one typing ping shows the bubble. The manager pings every 4 s, so it stays up while the bot works.
const TYPING_DURATION: &str = "6s";
/// A watcher that has run this long counts as healthy: the next exit starts the pauses again from the first.
const HEALTHY: Duration = Duration::from_secs(30);

static AUTOMATION_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)-1743|not authori[sz]ed to send apple events|apple events|automation|waiting for macos permission|control messages")
        .expect("a fixed pattern")
});
static FULL_DISK_BLOCK: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)full disk access|operation not permitted|permission denied|authorization denied|unable to open database|cannot open database|EPERM|EACCES")
        .expect("a fixed pattern")
});
static NODE_REFUSED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)denied|not granted|revoked|exec policy|not supported").expect("a fixed pattern"));

/// Whether an imsg error or timeout says macOS Automation is blocking the control of Messages.
pub fn is_automation_permission_block(text: &str, timed_out: bool) -> bool {
    timed_out || AUTOMATION_BLOCK.is_match(text)
}

/// Whether an imsg error says macOS Full Disk Access is missing.
pub fn is_full_disk_permission_block(text: &str) -> bool {
    FULL_DISK_BLOCK.is_match(text)
}

/// The standard status words for a Mac that waits for permission.
pub fn permission_waiting_detail(node_label: &str) -> String {
    if node_label.is_empty() { "waiting for macOS permission".to_owned() } else { format!("waiting for macOS permission on {node_label}") }
}

/// "IMCore bridge" or "Basic", for a status line.
pub fn tier_label(status: &Value) -> &'static str {
    if status.text("tier") == Some("advanced") { "IMCore bridge" } else { "Basic" }
}

/// What the channel can show with this Mac's imsg: typing bubbles and read receipts only with the IMCore bridge.
pub fn channel_capabilities(status: &Value) -> Capabilities {
    Capabilities {
        max_length: MAX_LENGTH,
        markdown_flavor: "plain",
        threads: false,
        files: true,
        typing: supports(status, "typing"),
        read_receipts: supports(status, "read"),
        tier: Some(if status.text("tier") == Some("advanced") { "advanced" } else { "basic" }),
    }
}

/// The imsg arguments for a presence signal on one chat: typing on or off, or marking it read.
pub fn presence_args(action: &str, chat_id: &str) -> Result<Vec<String>> {
    let id = js::trim(chat_id);
    if id.is_empty() || id.len() > 12 || !id.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(Error::new("iMessage presence needs a chat number."));
    }
    let args: &[&str] = match action {
        "typing" => &["typing", "--chat-id", id, "--duration", TYPING_DURATION, "--json"],
        "typing_stop" => &["typing", "--chat-id", id, "--stop", "true", "--json"],
        "read" => &["read", "--chat-id", id, "--json"],
        _ => return Err(Error::new("Unknown iMessage presence action.")),
    };
    Ok(args.iter().map(|arg| (*arg).to_owned()).collect())
}

fn presence_command(action: &str) -> &'static str {
    match action {
        "read" => "read",
        _ => "typing",
    }
}

/// How a send ended, when it didn't fail.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SendResult {
    pub skipped: bool,
    /// "automation" or "full_disk" when macOS is waiting for permission.
    pub permission_kind: Option<&'static str>,
    pub detail: String,
}

/// The code an error carries when imsg isn't installed.
pub const MISSING_CODE: &str = "IMSG_MISSING";

fn missing() -> Error {
    Error::coded(MISSING_CODE, IMSG_MISSING.as_str())
}

/// Runs a presence signal with imsg, if this Mac's status allows it. Never fails: a missed typing bubble is not an error.
pub async fn run_imsg_presence(action: &str, chat_id: &str, status: &Value, imsg: &dyn Imsg) -> bool {
    if !supports(status, presence_command(action)) {
        return false;
    }
    let Some(program) = imsg.find() else { return false };
    let Ok(args) = presence_args(action, chat_id) else { return false };
    let run = imsg.launch(&program, args, Duration::from_secs(10)).await;
    run.code == 0 && !run.timed_out
}

/// Sends one iMessage text with `imsg send --chat-id <id> --text <text>`. Detects macOS permission blocks and timeouts.
pub async fn run_imsg_send(chat_id: &str, text: &str, imsg: &dyn Imsg, timeout: Duration, node_label: &str) -> Result<SendResult> {
    let chat = js::trim(chat_id);
    if chat.is_empty() {
        return Err(Error::new("iMessage send requires a chatId."));
    }
    if js::trim(text).is_empty() {
        return Ok(SendResult { skipped: true, ..SendResult::default() });
    }
    let program = imsg.find().ok_or_else(missing)?;
    let mut args = vec!["send".to_owned()];
    args.extend(option("--chat-id", chat));
    args.extend(option("--text", text));
    let run = imsg.launch(&program, args, timeout).await;
    if run.missing {
        return Err(missing());
    }
    let combined = format!("{}\n{}", run.stderr, run.stdout);
    if run.timed_out || (run.code != 0 && is_automation_permission_block(&combined, run.timed_out)) {
        return Ok(SendResult { skipped: false, permission_kind: Some("automation"), detail: permission_waiting_detail(node_label) });
    }
    if run.code != 0 && is_full_disk_permission_block(&combined) {
        return Ok(SendResult { skipped: false, permission_kind: Some("full_disk"), detail: permission_waiting_detail(node_label) });
    }
    if run.code != 0 {
        let line =
            combined.split('\n').map(js::trim).find(|line| !line.is_empty()).map_or_else(|| format!("imsg send exited with code {}", run.code), str::to_owned);
        return Err(Error::new(line));
    }
    Ok(SendResult::default())
}

/// The first of these fields that is there (not null), as JavaScript's `a ?? b ?? c`.
fn coalesce<'a>(values: &[&'a Value]) -> &'a Value {
    values.iter().find(|value| !value.is_null()).copied().unwrap_or(&Value::Null)
}

/// A record of `imsg watch --json` or `imsg rpc`, as the inbound event the manager reads.
/// A record the Mac sent itself is marked `isSelf`; a record with no chat or no content is nothing.
pub fn normalize_imsg_event(raw: &Value, bot_handle: &str, bot_aliases: &[String]) -> Option<Value> {
    if !(raw.is_object() || raw.is_array()) {
        return None;
    }
    // A JSON-RPC notification or another wrapper holds the message in `params` or `message`.
    let msg = if json::truthy(raw.at("params")) && raw.at("params").is_object() {
        if raw.at("params").at("message").is_object() { raw.at("params").at("message") } else { raw.at("params") }
    } else if raw.at("message").is_object() {
        raw.at("message")
    } else {
        raw
    };
    let chat = msg.at("chat");
    let from_me = json::truthy(coalesce(&[msg.at("is_from_me"), msg.at("isFromMe"), msg.at("from_me"), msg.at("fromMe")]));
    let chat_id = coalesce(&[msg.at("chat_id"), msg.at("chatId"), chat.at("id")]);
    if chat_id.is_null() || chat_id.as_str() == Some("") {
        return None;
    }
    let sender_id =
        js::trim(&text_of(coalesce(&[msg.at("sender"), msg.at("sender_id"), msg.at("senderId"), msg.at("handle"), msg.at("from"), msg.at("author").at("id")])))
            .to_owned();
    let sender_display = js::trim(&if let value @ (Value::String(_) | Value::Number(_) | Value::Bool(_) | Value::Array(_) | Value::Object(_)) =
        coalesce(&[msg.at("sender_name"), msg.at("senderName"), msg.at("display_name"), msg.at("displayName"), msg.at("author").at("name")])
    {
        js::string(value)
    } else {
        sender_id.clone()
    })
    .to_owned();
    let text = msg.text("text").or_else(|| msg.text("body")).unwrap_or_default().to_owned();

    let attachments: Vec<Value> = msg
        .list("attachments")
        .iter()
        .filter(|attachment| attachment.is_object() || attachment.is_array())
        .map(|a| {
            let size_source = if json::truthy(a.at("size")) { a.at("size") } else { a.at("total_bytes") };
            let size = js::to_number(if size_source.is_null() { &Value::Bool(false) } else { size_source });
            let mut out = json!({
                "name": first_of(&[a.at("filename"), a.at("name"), a.at("transfer_name")], "attachment"),
                "mimeType": first_of(&[a.at("mime_type"), a.at("mimeType"), a.at("uti")], "application/octet-stream"),
                "size": json::number(if size.is_finite() { size } else { 0.0 }),
            });
            if json::truthy(a.at("path")) {
                out["path"] = json!(js::string(a.at("path")));
            }
            out
        })
        .collect();
    if js::trim(&text).is_empty() && attachments.is_empty() {
        return None;
    }

    let participants = if msg.at("participants").is_array() { msg.list("participants").len() } else { chat.list("participants").len() };
    let is_group = json::truthy(coalesce(&[msg.at("is_group"), msg.at("isGroup"), chat.at("is_group"), chat.at("isGroup")])) || participants > 2;

    // In a group, the bot is named by a flag, or by its handle or an alias in the text.
    let mut mentions_bot = json::truthy(coalesce(&[msg.at("mentions_bot"), msg.at("mentionsBot")]));
    if !mentions_bot && is_group && !text.is_empty() {
        let lower = text.to_lowercase();
        for needle in std::iter::once(bot_handle).chain(bot_aliases.iter().map(String::as_str)).filter(|needle| !js::trim(needle).is_empty()) {
            let clean = js::trim(needle).to_lowercase();
            if lower.contains(&format!("@{clean}")) || lower.contains(&clean) {
                mentions_bot = true;
                break;
            }
        }
    }

    let date = coalesce(&[msg.at("date"), msg.at("created_at"), msg.at("createdAt"), msg.at("timestamp")]);
    let parsed = match date {
        Value::Number(number) => number.as_f64(),
        Value::String(text) => bk_base::time::parse(text).map(|ms| ms as f64),
        _ => None,
    };
    let received = bk_base::time::iso(parsed.filter(|ms| ms.is_finite()).map_or_else(now_ms, |ms| ms as i64));

    let chat_text = js::string(chat_id);
    let mut event = json!({
        "channel": "imessage",
        "conversationId": chat_text,
        "sender": {
            "id": if sender_id.is_empty() { format!("chat-{chat_text}") } else { sender_id.clone() },
            "display": if !sender_display.is_empty() { sender_display } else if !sender_id.is_empty() { sender_id } else { format!("chat-{chat_text}") },
        },
        "isDirect": !is_group,
        "mentionsBot": mentions_bot,
    });
    if from_me {
        event["isSelf"] = json!(true);
    }
    // What it came over ("iMessage", "SMS", "RCS"), when the record says.
    if let Some(service) = msg.text("service").filter(|service| !service.is_empty()) {
        event["service"] = json!(service);
    }
    event["isBot"] = json!(false);
    event["text"] = json!(text);
    event["attachments"] = Value::Array(attachments);
    event["receivedAt"] = json!(received);
    let id = if json::truthy(msg.at("guid")) { msg.at("guid") } else { msg.at("id") };
    if json::truthy(id) {
        event["messageId"] = json!(js::string(id));
    }
    Some(event)
}

/// What a message came over, as Messages' own database has it, for a record of `imsg` that doesn't
/// say. Nothing when it can't be read.
fn service_in(db: &Path, guid: &str) -> Option<String> {
    let db = rusqlite::Connection::open_with_flags(db, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).ok()?;
    db.busy_timeout(Duration::from_secs(2)).ok()?;
    db.query_row("SELECT service FROM message WHERE guid = ?1", [guid], |row| row.get::<_, Option<String>>(0)).ok().flatten()
}

/// How a run of `imsg watch --json` ended.
struct WatchEnd {
    code: i32,
    error: String,
    stderr: String,
}

/// How the adapter is set up: which imsg, and how fast it polls and tries again.
#[derive(Clone)]
pub struct Options {
    pub imsg: Arc<dyn Imsg>,
    /// What the Mac's imsg status is, when it is already known.
    pub status: Option<Arc<ImsgStatusCache>>,
    pub send_timeout_ms: u64,
    pub poll_interval_ms: u64,
    pub reconnect_base_ms: u64,
    pub reconnect_max_ms: u64,
    pub watch_args: Vec<String>,
    /// Messages' database on this Mac, read for what a message came over.
    pub messages_db: Option<PathBuf>,
}

impl Options {
    /// The real imsg of this Mac.
    pub fn system() -> Self {
        let messages_db = std::env::var_os("HOME").map(|home| PathBuf::from(home).join("Library/Messages/chat.db"));
        Self { messages_db, ..Self::with(Arc::new(System)) }
    }

    pub fn with(imsg: Arc<dyn Imsg>) -> Self {
        Self {
            imsg,
            status: None,
            send_timeout_ms: 15_000,
            poll_interval_ms: 4000,
            reconnect_base_ms: 1000,
            reconnect_max_ms: 30_000,
            watch_args: vec!["watch".into(), "--json".into()],
            messages_db: None,
        }
    }
}

struct Live {
    cancel: CancellationToken,
    task: Option<JoinHandle<()>>,
}

#[derive(Default)]
struct State {
    ctx: Option<StartContext>,
    running: bool,
    node_label: String,
    /// What a node last reported with a watch poll.
    node_status: Option<Value>,
    live: Option<Live>,
}

struct Shared {
    options: Options,
    node: Option<Arc<dyn NodeBridge>>,
    local_status: Arc<ImsgStatusCache>,
    state: Mutex<State>,
}

/// The iMessage adapter of one connection.
pub struct IMessage(Arc<Shared>);

impl IMessage {
    pub fn new(options: Options, node: Option<Arc<dyn NodeBridge>>) -> Self {
        let local_status = options.status.clone().unwrap_or_else(|| ImsgStatusCache::system(options.imsg.clone()));
        Self(Arc::new(Shared { options, node, local_status, state: Mutex::default() }))
    }
}

fn is_node_mode(connection: &Value) -> bool {
    json::truthy(connection.at("nodeHostId")) || connection.text("transport") == Some("imsg_node")
}

impl Shared {
    fn bridge(&self, ctx: &StartContext) -> Option<Arc<dyn NodeBridge>> {
        self.node.clone().or_else(|| ctx.node.clone())
    }

    fn current_status(&self) -> Value {
        let (node_mode, node_status) = {
            let state = self.state.lock();
            (state.ctx.as_ref().is_some_and(|ctx| is_node_mode(&ctx.connection)), state.node_status.clone())
        };
        if node_mode { node_status.unwrap_or_else(|| unknown_status("not_checked")) } else { self.local_status.peek() }
    }

    fn next_delay(&self, attempt: &mut u32) -> u64 {
        let delay = backoff(self.options.reconnect_base_ms, self.options.reconnect_max_ms, *attempt);
        *attempt = (*attempt + 1).min(10);
        delay
    }

    /// One run of `imsg watch --json`: each record goes to the manager; ends when it exits or is stopped.
    async fn watch_once(&self, program: &str, ctx: &StartContext, cancel: &CancellationToken, events: &mut bool) -> Option<WatchEnd> {
        let spawned =
            Command::new(program).args(&self.options.watch_args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true).spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) => return Some(WatchEnd { code: 1, error: error.to_string(), stderr: String::new() }),
        };
        (ctx.on_status)(Status::new("connected", "Watching local iMessage via imsg."));
        let mut lines = child.stdout.take().map(|out| BufReader::new(out).lines());
        let mut stderr = child.stderr.take();
        let mut kept = String::new();
        let mut chunk = vec![0u8; 4096];
        loop {
            tokio::select! {
                () = cancel.cancelled() => {
                    let _ = child.start_kill();
                    let _ = child.wait().await;
                    return None;
                }
                line = async {
                    match lines.as_mut() {
                        Some(lines) => lines.next_line().await.ok().flatten(),
                        None => std::future::pending().await,
                    }
                } => {
                    match line {
                        Some(line) => {
                            let line = js::trim(&line);
                            if line.is_empty() { continue; }
                            // Status lines that aren't JSON are ignored.
                            if let Ok(parsed) = serde_json::from_str::<Value>(line)
                                && let Some(mut event) = normalize_imsg_event(&parsed, "", &[])
                            {
                                self.add_service(&mut event).await;
                                *events = true;
                                (ctx.on_message)(Event::new(event)).await;
                            }
                        }
                        None => lines = None,
                    }
                }
                read = async {
                    match stderr.as_mut() {
                        Some(stream) => stream.read(&mut chunk).await.unwrap_or(0),
                        None => std::future::pending().await,
                    }
                } => {
                    if read == 0 {
                        stderr = None;
                    } else {
                        let text = String::from_utf8_lossy(&chunk[..read]).into_owned();
                        kept.push_str(&text);
                        if js::len(&kept) > 4096 {
                            kept = js::tail(&kept, 4096).to_owned();
                        }
                        if is_full_disk_permission_block(&text) || is_automation_permission_block(&text, false) {
                            (ctx.on_status)(Status::new("waiting_permission", permission_waiting_detail("")));
                        }
                    }
                }
                status = child.wait(), if lines.is_none() && stderr.is_none() => {
                    return Some(WatchEnd { code: status.ok().and_then(|status| status.code()).unwrap_or(0), error: String::new(), stderr: kept });
                }
            }
        }
    }

    /// Says what a message of this Mac came over, where its record didn't. The person's own messages
    /// count only over iMessage, so one that stays unsaid doesn't.
    async fn add_service(&self, event: &mut Value) {
        let (None, Some(db), Some(guid)) = (event.get("service"), &self.options.messages_db, event.text("messageId")) else { return };
        let (db, guid) = (db.clone(), guid.to_owned());
        if let Ok(Some(service)) = tokio::task::spawn_blocking(move || service_in(&db, &guid)).await {
            event["service"] = json!(service);
        }
    }

    /// Watches this Mac's Messages until stopped, starting the program again after it exits.
    async fn local_loop(self: Arc<Self>, ctx: StartContext, cancel: CancellationToken) {
        let mut attempt = 0u32;
        loop {
            let Some(program) = self.options.imsg.find() else {
                (ctx.on_status)(Status::new("disconnected", IMSG_MISSING.as_str()));
                return;
            };
            let (started, mut events) = (Instant::now(), false);
            let Some(end) = self.watch_once(&program, &ctx, &cancel, &mut events).await else { return };
            if cancel.is_cancelled() {
                return;
            }
            if events || started.elapsed() >= HEALTHY {
                attempt = 0;
            }
            let combined = format!("{}\n{}", end.error, end.stderr);
            let delay = self.next_delay(&mut attempt);
            if is_full_disk_permission_block(&combined) || is_automation_permission_block(&combined, false) {
                (ctx.on_status)(Status::new("waiting_permission", permission_waiting_detail("")));
            } else {
                (ctx.on_status)(Status::new(
                    "reconnecting",
                    format!("imsg watcher exited ({}); retrying in {}s.", end.code, js::number(js::round(delay as f64 / 1000.0))),
                ));
            }
            if cancelled_during(&cancel, delay).await {
                return;
            }
        }
    }

    /// Asks the node for what came in since the last poll. False when polling should stop.
    async fn poll_node_once(&self, ctx: &StartContext, cancel: &CancellationToken, action: &str, cursor: &mut f64, attempt: &mut u32) -> Option<Next> {
        let connection = &ctx.connection;
        let Some(bridge) = self.bridge(ctx) else {
            (ctx.on_status)(Status::new("disconnected", "Node host transport is not configured for this workspace."));
            return None;
        };
        let (node, id, bot) = (text_of(connection.at("nodeHostId")), text_of(connection.at("id")), text_of(connection.at("botId")));
        let answer = tokio::select! {
            // Cancel is looked at first, so a channel that is being stopped asks the node for nothing new.
            biased;
            () = cancel.cancelled() => return None,
            answer = bridge.watch(&node, &id, &bot, action, *cursor) => answer,
        };
        if cancel.is_cancelled() {
            return None;
        }
        match answer {
            Ok(res) => {
                let label = {
                    let mut state = self.state.lock();
                    if json::truthy(res.at("nodeName")) {
                        state.node_label = js::string(res.at("nodeName"));
                    }
                    if res.at("imsg").is_object() {
                        state.node_status = Some(res.at("imsg").clone());
                    }
                    if state.node_label.is_empty() { node.clone() } else { state.node_label.clone() }
                };
                if json::truthy(res.at("waitingForPermission")) {
                    let detail = if json::truthy(res.at("detail")) { js::string(res.at("detail")) } else { permission_waiting_detail(&label) };
                    (ctx.on_status)(Status::new("waiting_permission", detail));
                } else {
                    *attempt = 0;
                    (ctx.on_status)(Status::new("connected", format!("Watching iMessage via node {label}.")));
                }
                if let Some(next) = res.at("cursor").as_f64().filter(|next| *next > *cursor) {
                    *cursor = next;
                }
                for raw in res.list("events") {
                    if cancel.is_cancelled() {
                        break;
                    }
                    let event = if raw.text("channel") == Some("imessage") && json::truthy(raw.at("conversationId")) {
                        Some(raw.clone())
                    } else {
                        normalize_imsg_event(raw, "", &[])
                    };
                    if let Some(event) = event {
                        (ctx.on_message)(Event::new(event)).await;
                    }
                }
                Some(Next { wait_ms: self.options.poll_interval_ms, restart: false })
            }
            Err(error) => {
                let said = if error.message().is_empty() { "Node watch failed." } else { error.message() };
                let label = {
                    let state = self.state.lock();
                    if state.node_label.is_empty() { node.clone() } else { state.node_label.clone() }
                };
                if NODE_REFUSED.is_match(said) {
                    (ctx.on_status)(Status::new("auth_error", said));
                    return None;
                }
                if is_automation_permission_block(said, false) || is_full_disk_permission_block(said) {
                    (ctx.on_status)(Status::new("waiting_permission", permission_waiting_detail(&label)));
                    return Some(Next { wait_ms: self.next_delay(attempt), restart: false });
                }
                let delay = self.next_delay(attempt);
                (ctx.on_status)(Status::new("reconnecting", format!("Node {label} unavailable ({said}); retrying.")));
                // The next poll starts the watch again on the node.
                Some(Next { wait_ms: delay, restart: true })
            }
        }
    }

    /// Polls a node until stopped.
    async fn node_loop(self: Arc<Self>, ctx: StartContext, cancel: CancellationToken, mut cursor: f64, mut attempt: u32, mut next: Option<Next>) {
        while let Some(wait) = next {
            if cancelled_during(&cancel, wait.wait_ms).await {
                return;
            }
            next = self.poll_node_once(&ctx, &cancel, if wait.restart { "start" } else { "poll" }, &mut cursor, &mut attempt).await;
        }
    }

    /// A typing bubble or a read receipt, here or on the node. Best effort.
    async fn presence(&self, action: &str, conversation: &str) {
        // One look at the state at a time: `current_status` takes the same lock, which can't be held twice.
        let ctx = self.state.lock().ctx.clone();
        let status = self.current_status();
        let Some(ctx) = ctx else { return };
        if !supports(&status, presence_command(action)) {
            return;
        }
        if is_node_mode(&ctx.connection) {
            if let Some(bridge) = self.bridge(&ctx) {
                let _ = bridge
                    .presence(
                        &text_of(ctx.connection.at("nodeHostId")),
                        &text_of(ctx.connection.at("id")),
                        &text_of(ctx.connection.at("botId")),
                        conversation,
                        action,
                    )
                    .await;
            }
            return;
        }
        run_imsg_presence(action, conversation, &status, &*self.options.imsg).await;
    }
}

/// How long to wait before the next poll of a node, and whether it starts the watch again (the node was unreachable).
struct Next {
    wait_ms: u64,
    restart: bool,
}

#[async_trait]
impl Adapter for IMessage {
    fn capabilities(&self) -> Capabilities {
        channel_capabilities(&self.0.current_status())
    }

    fn imsg_status(&self) -> Option<Value> {
        Some(self.0.current_status())
    }

    fn can_type(&self) -> bool {
        true
    }

    async fn typing(&self, at: &Place) -> Result<()> {
        self.0.presence("typing", &at.conversation_id).await;
        Ok(())
    }

    async fn stop_typing(&self, at: &Place) {
        self.0.presence("typing_stop", &at.conversation_id).await;
    }

    fn can_mark_read(&self) -> bool {
        true
    }

    async fn mark_read(&self, at: &Place) {
        self.0.presence("read", &at.conversation_id).await;
    }

    async fn start(&self, ctx: StartContext) -> Result<()> {
        let shared = &self.0;
        let cancel = ctx.cancel.child_token();
        {
            let mut state = shared.state.lock();
            state.ctx = Some(ctx.clone());
            state.running = true;
            let name = if json::truthy(ctx.connection.at("nodeHostName")) { ctx.connection.at("nodeHostName") } else { ctx.connection.at("nodeHostId") };
            state.node_label = if json::truthy(name) { js::string(name) } else { String::new() };
        }
        if is_node_mode(&ctx.connection) {
            if !json::truthy(ctx.connection.at("nodeHostId")) {
                return Err(Error::new("iMessage node transport requires a nodeHostId."));
            }
            let (mut cursor, mut attempt) = (0.0, 0u32);
            let next = shared.poll_node_once(&ctx, &cancel, "start", &mut cursor, &mut attempt).await;
            let task = next.map(|next| tokio::spawn(shared.clone().node_loop(ctx.clone(), cancel.clone(), cursor, attempt, Some(next))));
            shared.state.lock().live = Some(Live { cancel, task });
            return Ok(());
        }
        shared.local_status.refresh().await;
        if shared.options.imsg.find().is_none() {
            (ctx.on_status)(Status::new("disconnected", IMSG_MISSING.as_str()));
            return Err(missing());
        }
        let task = tokio::spawn(shared.clone().local_loop(ctx, cancel.clone()));
        shared.state.lock().live = Some(Live { cancel, task: Some(task) });
        Ok(())
    }

    async fn stop(&self) {
        let (live, ctx) = {
            let mut state = self.0.state.lock();
            state.running = false;
            (state.live.take(), state.ctx.clone())
        };
        if let Some(mut live) = live {
            live.cancel.cancel();
            if let Some(task) = live.task.take() {
                let _ = task.await;
            }
        }
        // Best-effort cleanup on the node.
        if let Some(ctx) = ctx.filter(|ctx| is_node_mode(&ctx.connection))
            && let Some(bridge) = self.0.bridge(&ctx)
        {
            let _ = bridge
                .watch(&text_of(ctx.connection.at("nodeHostId")), &text_of(ctx.connection.at("id")), &text_of(ctx.connection.at("botId")), "stop", 0.0)
                .await;
        }
    }

    async fn send(&self, to: &Outgoing) -> Result<Delivery> {
        let (ctx, running, label) = {
            let state = self.0.state.lock();
            (state.ctx.clone(), state.running, state.node_label.clone())
        };
        let ctx = ctx.ok_or_else(|| Error::new("iMessage adapter is not started."))?;
        let formatted = format_for_channel(&to.text, "plain");
        let chunks = split_message(&formatted, MAX_LENGTH);
        let conn = &ctx.connection;
        let node_mode = is_node_mode(conn);
        let mut label = label;
        for chunk in &chunks {
            if node_mode {
                let bridge = self.0.bridge(&ctx).ok_or_else(|| Error::new("Node host transport is not configured for iMessage send."))?;
                let node = text_of(conn.at("nodeHostId"));
                let res = bridge.send(&node, &text_of(conn.at("id")), &text_of(conn.at("botId")), &to.conversation_id, chunk).await?;
                if json::truthy(res.at("nodeName")) {
                    label = js::string(res.at("nodeName"));
                    self.0.state.lock().node_label.clone_from(&label);
                }
                let effective = if label.is_empty() { node } else { label.clone() };
                if json::truthy(res.at("waitingForPermission")) {
                    let detail = if json::truthy(res.at("detail")) { js::string(res.at("detail")) } else { permission_waiting_detail(&effective) };
                    (ctx.on_status)(Status::new("waiting_permission", detail.clone()));
                    return Ok(Delivery { waiting_for_permission: true, detail, ..Delivery::default() });
                }
                if res.at("ok") == &Value::Bool(false) {
                    return Err(Error::new(if json::truthy(res.at("error")) { js::string(res.at("error")) } else { "Node iMessage send failed.".to_owned() }));
                }
            } else {
                let sent = run_imsg_send(&to.conversation_id, chunk, &*self.0.options.imsg, Duration::from_millis(self.0.options.send_timeout_ms), "").await?;
                if sent.permission_kind.is_some() {
                    (ctx.on_status)(Status::new("waiting_permission", sent.detail.clone()));
                    return Ok(Delivery { waiting_for_permission: true, detail: sent.detail, ..Delivery::default() });
                }
            }
        }
        if running {
            let detail = if node_mode {
                format!("Connected via node {}.", if label.is_empty() { text_of(conn.at("nodeHostId")) } else { label })
            } else {
                "Watching local iMessage via imsg.".to_owned()
            };
            (ctx.on_status)(Status::new("connected", detail));
        }
        Ok(Delivery::default())
    }

    async fn test(&self, connection: &Value, _secrets: &Secrets, node: Option<&Arc<dyn NodeBridge>>) -> Result<Tested> {
        let refused = |state: &str, detail: String| Ok(Tested { ok: false, state: Some(state.to_owned()), detail, imsg: None });
        if is_node_mode(connection) {
            if !json::truthy(connection.at("nodeHostId")) {
                return refused("disconnected", "Select a Mac node host first.".into());
            }
            let Some(bridge) = self.0.node.clone().or_else(|| node.cloned()) else {
                return refused("disconnected", "Node host transport is unavailable.".into());
            };
            let checked = bridge.check_node(&js::string(connection.at("nodeHostId"))).await?;
            return Ok(Tested {
                ok: json::truthy(checked.at("ok")),
                state: checked.text("state").map(str::to_owned),
                detail: text_of(checked.at("detail")),
                imsg: None,
            });
        }
        let imsg = &*self.0.options.imsg;
        let Some(program) = imsg.find() else { return refused("disconnected", IMSG_MISSING.clone()) };
        let run = imsg.launch(&program, vec!["chats".into(), "--limit".into(), "1".into(), "--json".into()], Duration::from_secs(10)).await;
        if run.missing {
            return refused("disconnected", IMSG_MISSING.clone());
        }
        let combined = format!("{}\n{}", run.stderr, run.stdout);
        if run.timed_out || (run.code != 0 && is_automation_permission_block(&combined, run.timed_out)) {
            return refused("waiting_permission", permission_waiting_detail(""));
        }
        if run.code != 0 && is_full_disk_permission_block(&combined) {
            return refused("waiting_permission", NO_DISK_ACCESS.to_owned());
        }
        if run.code != 0 {
            let said = js::head(js::trim(&combined), 200);
            return refused("disconnected", if said.is_empty() { "imsg check failed.".to_owned() } else { said.to_owned() });
        }
        let status = self.0.local_status.refresh().await;
        Ok(Tested { ok: true, state: Some("connected".into()), detail: format!("imsg ready at {program} ({}).", tier_label(&status)), imsg: Some(status) })
    }
}
