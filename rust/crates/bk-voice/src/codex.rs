//! Live voice on the person's ChatGPT sign-in, through the Codex app-server. Each session runs its
//! own `codex app-server`, because the realtime calls are part of Codex's experimental API and the
//! chats' own app-server runs without it.
//!
//! How it goes (the same as in Codex's own generated protocol types):
//!  1. `initialize` with `capabilities.experimentalApi: true`.
//!  2. `thread/start`: an ephemeral thread in an empty folder, with no tools of Codex's own, the
//!     voice's instructions, and the voice's tools as one namespace of dynamic tools.
//!  3. `thread/realtime/start` with a WebRTC offer, version "v3". The answer SDP comes in a
//!     `thread/realtime/sdp` notification.
//!  4. A tool call is the server request `item/tool/call`; the answer is its JSON-RPC result.
//!  5. `thread/realtime/stop` ends it, and the process is closed.
//!
//! OpenAI doesn't document this; it is experimental in Codex and may change with a Codex update.
//! The process and its JSON-RPC lines are the app's: they come in as a [`Connector`], so this crate
//! keeps no process of its own and a test plays Codex.
//!
//! Computer use takes a session of its own ([`CodexVoice::computer`]): no tools and no sound, only
//! the offer's data channel, which the host holds itself.
//!
//! Follows desktop/desktop/codexvoice.mjs (`CodexVoice`).

use std::{
    collections::HashMap,
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Error, Json, JsonMut, Result, Value, js, json};
use bk_core::BoxFuture;
use parking_lot::Mutex;
use tokio::{sync::oneshot, task::JoinHandle};

use crate::voice::{CodexAnswer, CodexHelper, CodexLive};

const NAMESPACE: &str = "botkins";
const ANSWER_MS: Duration = Duration::from_millis(20_000);
const VOICES_FRESH_MS: Duration = Duration::from_secs(10 * 60);
const PREVIEW_MAX_MS: Duration = Duration::from_millis(25_000);
const PREVIEW_VOICE_RULES: &str = "You are demonstrating your voice. Wait until a sample sentence is sent, then read that exact sentence aloud naturally once and stop. Do not add commentary, greetings, or follow-up questions.";

/// Codex's own tools, all off: the voice's thread only relays to the bot.
fn no_features() -> Value {
    json!({
        "shell_tool": false,
        "unified_exec": false,
        "apply_patch_freeform": false,
        "apps": false,
        "plugins": false,
        "hooks": false,
        "codex_hooks": false,
        "multi_agent": false,
        "js_repl": false,
        "browser_use": false,
        "computer_use": false,
        "image_generation": false,
        "memories": false,
        "memory_tool": false,
        "view_image": false,
        "code_mode": {"enabled": false, "direct_only_tool_namespaces": [NAMESPACE]},
        "web_search": false,
        "standalone_web_search": false,
        "collab": false,
        "multi_agent_v2": false,
        "goals": false,
        "tool_search": false,
        "tool_suggest": false,
    })
}

/// Why a request to Codex got no result.
#[derive(Clone, Debug, PartialEq)]
pub struct PeerError {
    pub message: String,
}

/// What the peer asks Codex's side to do for it: a request of the server, answered with a result or `(code, message)`.
pub type Served = std::result::Result<Value, (i64, String)>;

/// A JSON-RPC peer on a running `codex app-server`.
/// What takes the notifications of a server: `(method, params)`.
pub type Notified = Arc<dyn Fn(&str, &Value) + Send + Sync>;
/// What is told of what happens in a session: `(session, event)`.
pub type EventFn = Arc<dyn Fn(&str, Event) + Send + Sync>;
/// What is told of a session that was started for a chat: `(session, about)`.
pub type SessionFn = Arc<dyn Fn(&str, Value) + Send + Sync>;

pub trait Peer: Send + Sync {
    /// A request, with the time it may take.
    fn request(&self, method: &str, params: Value, timeout: Duration) -> BoxFuture<std::result::Result<Value, PeerError>>;
    /// A notification with no answer.
    fn notify(&self, method: &str, params: Value);
    /// Takes every notification of the server.
    fn on_notification(&self, handler: Notified);
    /// Takes every request of the server.
    fn on_request(&self, handler: Arc<dyn Fn(String, Value) -> BoxFuture<Served> + Send + Sync>);
    /// Ends when the process does.
    fn exited(&self) -> BoxFuture<()>;
    fn close(&self) -> BoxFuture<()>;
}

/// Starts Codex and asks it who is signed in.
pub trait Connector: Send + Sync {
    /// A new `codex app-server`. Fails with a sentence when the CLI isn't installed.
    fn connect(&self) -> BoxFuture<Result<Arc<dyn Peer>>>;
    /// Whether Codex is installed and signed in with ChatGPT.
    fn signed_in(&self) -> BoxFuture<bool>;
}

/// What happens in a session, for the page.
#[derive(Clone, Debug, PartialEq)]
pub enum Event {
    /// Words of the person or of the voice.
    Transcript { role: String, item: Option<String>, text: String, is_final: bool, started: bool },
    /// Codex ended it, with a reason when it gave one.
    Ended { reason: Option<String> },
}

/// What the app does when something happens in a session.
pub struct Callbacks {
    /// Runs a tool the voice called: `(session, tool, arguments)`.
    pub on_tool: Arc<dyn Fn(String, String, Value) -> BoxFuture<Result<String>> + Send + Sync>,
    pub on_event: EventFn,
    /// A session was started for that chat (`chatId`, `botId`, `author`), so its tool calls can be run there.
    pub on_session: SessionFn,
    /// The name of the bot whose session is starting, for a caller that doesn't say.
    pub bot_name: Arc<dyn Fn() -> String + Send + Sync>,
    pub log: Arc<dyn Fn(&str) + Send + Sync>,
}

/// Keeps persona, notes and chat context for the realtime v3 voice model while dropping direct-tool
/// instructions meant for providers whose voice model calls `ask_bot` itself (Codex v3's voice model
/// has no `ask_bot` tool; it delegates to the backing Codex thread and acknowledges via
/// `delegationAckFiller`).
fn voice_context(instructions: &str) -> String {
    if js::trim(instructions).is_empty() {
        return String::new();
    }
    // What a call says about its work names the other tools too: this voice's rules say how to hand those over.
    let kept: Vec<&str> = split_paragraphs(instructions).into_iter().filter(|part| !mentions_a_tool(part)).collect();
    js::head(js::trim(&kept.join("\n\n")), 16_000).to_owned()
}

/// `text.split(/\n\n+/)`.
fn split_paragraphs(text: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let bytes = text.as_bytes();
    let mut at = 0;
    while at + 1 < bytes.len() {
        if bytes[at] == b'\n' && bytes[at + 1] == b'\n' {
            parts.push(&text[start..at]);
            while at < bytes.len() && bytes[at] == b'\n' {
                at += 1;
            }
            start = at;
        } else {
            at += 1;
        }
    }
    parts.push(&text[start..]);
    parts
}

/// `/\b(?:ask_bot|bot_status|stop_bot)\b|Never call a tool silently/i`.
fn mentions_a_tool(part: &str) -> bool {
    let lower = part.to_lowercase();
    if lower.contains("never call a tool silently") {
        return true;
    }
    let word = |c: Option<char>| c.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_');
    ["ask_bot", "bot_status", "stop_bot"]
        .into_iter()
        .any(|tool| lower.match_indices(tool).any(|(at, found)| !word(lower[..at].chars().next_back()) && !word(lower[at + found.len()..].chars().next())))
}

/// Developer-role voice prompt included in realtime v3 `initialItems` (no unsolicited startup reply).
fn voice_rules(name: &str, instructions: &str) -> String {
    let mut parts = vec![format!(
        "{}You have no tools of your own — your backing assistant runs the bot's tools. For every request beyond simple greetings or asking who you are, you MUST delegate to the assistant immediately. That includes how the work is going, a correction to it, and a request to stop it. Never just say you will check without delegating, and never guess or make up personal details, calendar events, messages, reminders, files, smart-home state, or web facts. When I stop in the middle of a sentence to think, wait for the rest. Say only what the assistant's answer says. Speak as the one doing the work: say \"Got it, I'll take care of that\", never that you'll ask, tell or pass it to the bot, the assistant or the chat. Speak the language I speak.",
        if name.is_empty() {
            String::new()
        } else {
            format!(
                "You are the voice of my bot \"{name}\". When I ask who you are, you are {name}. Never say that you are ChatGPT, Codex, or another OpenAI assistant. "
            )
        }
    )];
    let extra = voice_context(instructions);
    if !extra.is_empty() {
        parts.push(extra);
    }
    parts.join("\n\n")
}

/// Developer instructions for the backing Codex model when realtime v3 delegates a turn. `more`: the session also has
/// the tools about the work under way.
fn backend_rules(name: &str, more: bool) -> String {
    let relay = if name.is_empty() { "You are the relay for the bot. ".to_owned() } else { format!("You are the relay for the bot \"{name}\". ") };
    let work = if more {
        format!(
            "When the person asks how the work is going, what is done or what is happening now, call {NAMESPACE}.bot_status and nothing else. When they clearly ask to stop the work itself, call {NAMESPACE}.stop_bot: never because they said stop, wait or quiet to you, or are hanging up. "
        )
    } else {
        String::new()
    };
    let (other, which) = if more { ("other ", "one of these tools".to_owned()) } else { ("", format!("{NAMESPACE}.ask_bot")) };
    format!(
        "{relay}{work}For every {other}delegated user request, call the {NAMESPACE}.ask_bot tool immediately with the person's request in their own words. Do not output filler or commentary before calling the tool (the voice model already acknowledges). Never guess or answer without calling {which}. After receiving the tool result, return a brief spoken answer containing only what the tool returned."
    )
}

fn capitalized(id: &str) -> String {
    let mut chars = id.chars();
    chars.next().map(|first| first.to_uppercase().chain(chars).collect()).unwrap_or_default()
}

#[derive(Default)]
struct Run {
    thread_id: Option<String>,
    peer: Option<Arc<dyn Peer>>,
    dir: Option<PathBuf>,
    ended: bool,
    told: bool,
    watchdog: Option<JoinHandle<()>>,
}

/// What a computer session is told when Codex ends it.
pub type Closed = Arc<dyn Fn() + Send + Sync>;

struct Session {
    id: String,
    chat_id: Option<String>,
    preview: bool,
    /// A computer session: who holds its channel hears the end, not the page.
    on_close: Option<Closed>,
    run: Mutex<Run>,
}

/// Stops the session it holds when the one who asked for it stops waiting.
struct Unfinished(Option<(Arc<CodexVoice>, Arc<Session>)>);

impl Drop for Unfinished {
    fn drop(&mut self) {
        if let Some((voice, session)) = self.0.take() {
            tokio::spawn(async move { voice.stop(&session).await });
        }
    }
}

/// The answer of a session to its offer, once.
type Answer = Arc<Mutex<Option<oneshot::Sender<std::result::Result<String, String>>>>>;

fn settle(answer: &Answer, result: std::result::Result<String, String>) {
    if let Some(tell) = answer.lock().take() {
        let _ = tell.send(result);
    }
}

pub struct CodexVoice {
    connector: Arc<dyn Connector>,
    callbacks: Callbacks,
    signed: Mutex<bool>,
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    voice_list: Mutex<Option<(Instant, Vec<Value>)>>,
}

fn peer_error(error: PeerError) -> Error {
    Error::system(error.message)
}

/// What is watched in a realtime thread, and what is said when it ends.
struct Watching {
    transcripts: bool,
    ended_text: &'static str,
    closed_text: &'static str,
    label: &'static str,
}

impl CodexVoice {
    pub fn new(connector: Arc<dyn Connector>, callbacks: Callbacks) -> Arc<Self> {
        Arc::new(Self { connector, callbacks, signed: Mutex::new(false), sessions: Mutex::new(HashMap::new()), voice_list: Mutex::new(None) })
    }

    fn log(&self, text: &str) {
        (self.callbacks.log)(text);
    }

    async fn initialize(peer: &Arc<dyn Peer>) -> std::result::Result<(), PeerError> {
        peer.request(
            "initialize",
            json!({"clientInfo": {"name": "botkins-voice", "title": "Botkins voice", "version": "1"}, "capabilities": {"experimentalApi": true}}),
            Duration::from_secs(30),
        )
        .await?;
        peer.notify("initialized", Value::Null);
        Ok(())
    }

    /// The voices Codex's live voice has. Only Codex knows them, so it is asked, in a short run of
    /// its own, and the answer is kept for ten minutes. Nothing when it can't be asked.
    pub async fn listed_voices(&self) -> Vec<Value> {
        if let Some((at, list)) = &*self.voice_list.lock()
            && at.elapsed() < VOICES_FRESH_MS
        {
            return list.clone();
        }
        let peer = match self.connector.connect().await {
            Ok(peer) => peer,
            Err(error) => {
                self.log(&format!("Codex voice: its voices couldn't be listed: {}", error.message()));
                return Vec::new();
            }
        };
        let listed = async {
            Self::initialize(&peer).await?;
            peer.request("thread/realtime/listVoices", json!({}), Duration::from_secs(15)).await
        }
        .await;
        peer.close().await;
        match listed {
            Ok(answer) => {
                let list: Vec<Value> = answer
                    .at("voices")
                    .list("v3")
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|id| !id.is_empty())
                    .map(|id| json!({"id": id, "name": capitalized(id)}))
                    .collect();
                *self.voice_list.lock() = Some((Instant::now(), list.clone()));
                list
            }
            Err(error) => {
                self.log(&format!("Codex voice: its voices couldn't be listed: {}", error.message));
                Vec::new()
            }
        }
    }

    async fn stop(&self, session: &Arc<Session>) {
        let (first, peer, thread, dir) = {
            let mut run = session.run.lock();
            let first = !run.ended;
            run.ended = true;
            if let Some(watchdog) = run.watchdog.take() {
                watchdog.abort();
            }
            (first, run.peer.take(), run.thread_id.take(), run.dir.take())
        };
        self.sessions.lock().remove(&session.id);
        if let Some(peer) = peer {
            if let (true, Some(thread)) = (first, thread) {
                let _ = peer.request("thread/realtime/stop", json!({"threadId": thread}), Duration::from_secs(10)).await;
            }
            peer.close().await;
        }
        if let Some(dir) = dir {
            let _ = tokio::fs::remove_dir_all(dir).await;
        }
    }

    /// Codex ended it: the page hears so, once.
    fn closed(self: &Arc<Self>, session: &Arc<Session>, reason: Option<&str>) {
        {
            let mut run = session.run.lock();
            if std::mem::replace(&mut run.told, true) {
                return;
            }
        }
        match &session.on_close {
            Some(on_close) => on_close(),
            None => (self.callbacks.on_event)(&session.id, Event::Ended { reason: reason.map(str::to_owned) }),
        }
        let (this, session) = (self.clone(), session.clone());
        tokio::spawn(async move { this.stop(&session).await });
    }

    /// Ends every session (the app quits).
    pub async fn close(&self) {
        let sessions: Vec<Arc<Session>> = self.sessions.lock().values().cloned().collect();
        for session in sessions {
            self.stop(&session).await;
        }
    }

    async fn work_dir(prefix: &str) -> Result<PathBuf> {
        let name: String = bk_base::random_bytes::<8>().iter().map(|byte| format!("{byte:02x}")).collect();
        let dir = std::env::temp_dir().join(format!("{prefix}{name}"));
        tokio::fs::create_dir(&dir).await.map_err(|error| Error::system(error.to_string()))?;
        Ok(dir)
    }

    fn replaced(session: &Arc<Session>) -> Result<()> {
        if session.run.lock().ended { Err(Error::system("Codex voice session was replaced.")) } else { Ok(()) }
    }

    /// Reads the notifications of a realtime thread for the one that is waiting for its answer.
    fn watch(self: &Arc<Self>, session: &Arc<Session>, peer: &Arc<dyn Peer>, answer: &Answer, kind: Watching) {
        let Watching { transcripts, ended_text, closed_text, label } = kind;
        let (this, session, answer) = (self.clone(), session.clone(), answer.clone());
        let roles: Mutex<HashMap<String, String>> = Mutex::new(HashMap::new());
        let format: Mutex<Option<&'static str>> = Mutex::new(None);
        peer.on_notification(Arc::new(move |method, params| {
            let Some(rest) = method.strip_prefix("thread/realtime/") else { return };
            let thread = session.run.lock().thread_id.clone();
            if thread.is_none() || params.text("threadId") != thread.as_deref() {
                return;
            }
            let id = session.id.clone();
            match rest {
                "sdp" if params.text("sdp").is_some() => settle(&answer, Ok(params.text("sdp").unwrap_or("").to_owned())),
                "error" => {
                    let message = params.get("message").filter(|message| !message.is_null()).map_or_else(|| "Codex reported an error.".to_owned(), js::string);
                    this.log(&format!("Codex voice{label} error: {message}"));
                    settle(&answer, Err(message));
                    this.closed(&session, Some(ended_text));
                }
                "closed" => {
                    settle(&answer, Err(closed_text.to_owned()));
                    this.closed(&session, None);
                }
                "item/started" | "item/completed" if transcripts => {
                    let item = params.at("item");
                    let (Some(item_id), Some(role)) = (item.text("id"), item.text("role").filter(|role| matches!(*role, "user" | "assistant"))) else { return };
                    if item.text("type") != Some("transcriptSegment") {
                        return;
                    }
                    // Newer app servers identify transcript items. Some also emit the older flat stream.
                    // Use one stream for this session so a second delivery cannot duplicate the words.
                    if *format.lock().get_or_insert("items") != "items" {
                        return;
                    }
                    let is_final = rest.ends_with("completed");
                    if is_final {
                        roles.lock().remove(item_id);
                    } else {
                        roles.lock().insert(item_id.to_owned(), role.to_owned());
                    }
                    (this.callbacks.on_event)(
                        &id,
                        Event::Transcript {
                            role: role.to_owned(),
                            item: Some(item_id.to_owned()),
                            text: item.text("text").unwrap_or("").to_owned(),
                            is_final,
                            started: !is_final,
                        },
                    );
                }
                "item/transcript/delta" if transcripts => {
                    let role = params.text("itemId").and_then(|item| roles.lock().get(item).cloned());
                    if let (Some(role), Some(delta)) = (role, params.text("delta")) {
                        (this.callbacks.on_event)(
                            &id,
                            Event::Transcript { role, item: params.text("itemId").map(str::to_owned), text: delta.to_owned(), is_final: false, started: false },
                        );
                    }
                }
                "transcript/delta" | "transcript/done" if transcripts => {
                    if *format.lock().get_or_insert("flat") != "flat" {
                        return;
                    }
                    let is_final = rest.ends_with("done");
                    let text = if is_final { params.text("text") } else { params.text("delta") };
                    if let (Some(role), Some(text)) = (params.text("role").filter(|role| matches!(*role, "user" | "assistant")), text)
                        && (!text.is_empty() || is_final)
                    {
                        (this.callbacks.on_event)(
                            &id,
                            Event::Transcript { role: role.to_owned(), item: None, text: text.to_owned(), is_final, started: false },
                        );
                    }
                }
                _ => {}
            }
        }));
    }

    fn watch_exit(self: &Arc<Self>, session: &Arc<Session>, peer: &Arc<dyn Peer>) {
        let (this, session, exited) = (self.clone(), session.clone(), peer.exited());
        tokio::spawn(async move {
            exited.await;
            let ended = session.run.lock().ended;
            this.closed(&session, if ended { None } else { Some("Codex stopped.") });
        });
    }

    async fn start_thread(
        peer: &Arc<dyn Peer>,
        dir: &std::path::Path,
        tools: Value,
        instructions: &str,
        isolated: bool,
    ) -> std::result::Result<Value, PeerError> {
        // Every MCP server in the person's Codex settings is off for this thread.
        let config = peer.request("config/read", json!({"includeLayers": false}), Duration::from_secs(15)).await.ok();
        // A computer session doesn't start when those servers can't be told apart.
        if isolated && config.as_ref().is_none_or(|config| config.object("config").is_none()) {
            return Err(PeerError { message: "Could not isolate the ChatGPT session.".to_owned() });
        }
        let servers: Vec<String> =
            config.as_ref().and_then(|config| config.at("config").object("mcp_servers")).map(|servers| servers.keys().cloned().collect()).unwrap_or_default();
        let disabled: serde_json::Map<String, Value> = servers.into_iter().map(|name| (name, json!({"enabled": false}))).collect();
        peer.request(
            "thread/start",
            json!({
                "cwd": dir.to_string_lossy(),
                "ephemeral": true,
                "persistSession": false,
                "sandbox": "read-only",
                "approvalPolicy": "never",
                "dynamicTools": tools,
                "baseInstructions": instructions,
                "config": {"web_search": "disabled", "mcp_servers": disabled, "features": no_features(), "agents": {"enabled": false}},
            }),
            Duration::from_secs(30),
        )
        .await
    }

    /// Starts one session for a WebRTC offer. Answers with the SDP and the id once Codex has the answer.
    pub async fn start(self: &Arc<Self>, request: CodexLive) -> Result<CodexAnswer> {
        let CodexLive { sdp, voice, instructions, tools, chat_id, bot_id, bot_name, author, delivery, drives } = request;
        let id = format!("codex-{}", bk_base::uuid());
        let session = Arc::new(Session { id: id.clone(), chat_id: chat_id.clone(), preview: false, on_close: None, run: Mutex::new(Run::default()) });
        // One live Codex voice session per chat: starting a new one replaces any stale or in-flight
        // session for the same chat so two app-server instances can never double-transcribe or race ask_bot.
        if let Some(chat) = chat_id.as_deref().filter(|chat| !chat.is_empty()) {
            let old: Vec<Arc<Session>> = self.sessions.lock().values().filter(|old| !old.preview && old.chat_id.as_deref() == Some(chat)).cloned().collect();
            for old in old {
                let this = self.clone();
                tokio::spawn(async move { this.stop(&old).await });
            }
        }
        self.sessions.lock().insert(id.clone(), session.clone());
        // Before anything is started: a tool call must find its chat as soon as the voice can speak.
        if let Some(chat) = chat_id.as_deref().filter(|chat| !chat.is_empty()) {
            let mut about = json!({"chatId": chat, "botId": bot_id});
            if let Some(author) = &author {
                about.put("author", author.clone());
            }
            if let Some(delivery) = delivery.as_deref().filter(|delivery| !delivery.is_empty()) {
                about.put("delivery", delivery);
            }
            if drives {
                about.put("place", "car");
            }
            (self.callbacks.on_session)(&id, about);
        }
        let started = self.begin(&session, sdp, voice, instructions, tools, bot_name).await;
        match started {
            Ok(answer) => Ok(answer),
            Err(error) => {
                self.log(&format!("Codex voice: {}", error.message()));
                let (this, session) = (self.clone(), session.clone());
                tokio::spawn(async move { this.stop(&session).await });
                Err(error)
            }
        }
    }

    async fn begin(
        self: &Arc<Self>,
        session: &Arc<Session>,
        sdp: String,
        voice: Option<String>,
        instructions: String,
        tools: Vec<Value>,
        bot_name: Option<String>,
    ) -> Result<CodexAnswer> {
        let dir = Self::work_dir("botkins-voice-").await?;
        session.run.lock().dir = Some(dir.clone());
        Self::replaced(session)?;
        let peer = self.connector.connect().await?;
        session.run.lock().peer = Some(peer.clone());
        Self::replaced(session)?;
        let (tell, answered) = oneshot::channel();
        let answer: Answer = Arc::new(Mutex::new(Some(tell)));
        self.watch(
            session,
            &peer,
            &answer,
            Watching { transcripts: true, ended_text: "Codex ended the live voice.", closed_text: "Codex closed the live voice.", label: "" },
        );
        let (this, id) = (self.clone(), session.id.clone());
        let thread_of = session.clone();
        peer.on_request(Arc::new(move |method, params| {
            let (this, id, thread_of) = (this.clone(), id.clone(), thread_of.clone());
            Box::pin(async move {
                let thread = thread_of.run.lock().thread_id.clone();
                if method != "item/tool/call" || params.text("threadId") != thread.as_deref() || params.text("namespace") != Some(NAMESPACE) {
                    return Err((-32601, "The live voice has only Botkins' tools.".to_owned()));
                }
                let arguments = params.get("arguments").filter(|arguments| !arguments.is_null()).cloned().unwrap_or_else(|| json!({}));
                let tool = params.get("tool").map_or_else(|| "undefined".to_owned(), js::string);
                Ok(match (this.callbacks.on_tool)(id, tool, arguments).await {
                    Ok(text) => json!({"contentItems": [{"type": "inputText", "text": text}], "success": true}),
                    Err(error) => json!({"contentItems": [{"type": "inputText", "text": error.message()}], "success": false}),
                })
            })
        }));
        self.watch_exit(session, &peer);
        Self::initialize(&peer).await.map_err(peer_error)?;
        let namespace = json!([{
            "type": "namespace",
            "name": NAMESPACE,
            "description": "Botkins, which runs the bot.",
            "tools": tools.iter().map(|tool| json!({"type": "function", "name": tool.at("name"), "description": tool.at("description"), "inputSchema": tool.at("parameters")})).collect::<Vec<_>>(),
        }]);
        let base = if instructions.is_empty() { "You relay requests to the bot with its tool." } else { instructions.as_str() };
        let started = Self::start_thread(&peer, &dir, namespace, base, false).await.map_err(peer_error)?;
        // Realtime v3 has voices of its own: a voice it doesn't list is left for Codex to choose.
        let usable = match voice.as_deref().filter(|voice| !voice.is_empty()) {
            Some(voice) => peer
                .request("thread/realtime/listVoices", json!({}), Duration::from_secs(15))
                .await
                .ok()
                .is_some_and(|listed| listed.at("voices").list("v3").iter().any(|known| known.as_str() == Some(voice))),
            None => false,
        };
        let thread = started.at("thread").text("id").filter(|id| !id.is_empty()).map(str::to_owned);
        let Some(thread) = thread else { return Err(Error::system("Codex didn't start a thread.")) };
        session.run.lock().thread_id = Some(thread.clone());
        let name = bot_name.unwrap_or_else(|| (self.callbacks.bot_name)());
        let mut params = json!({
            "threadId": thread,
            "outputModality": "audio",
            "transport": {"type": "webrtc", "sdp": sdp},
            "version": "v3",
            "includeStartupContext": false,
            "delegationAckFiller": true,
            "realtimeStartInstructions": backend_rules(&name, tools.iter().any(|tool| tool.text("name") == Some("bot_status"))),
            "initialItems": [{"role": "developer", "text": voice_rules(&name, &instructions)}],
        });
        if let (true, Some(voice)) = (usable, &voice) {
            params.put("voice", voice.clone());
        }
        peer.request("thread/realtime/start", params, Duration::from_secs(30)).await.map_err(peer_error)?;
        let remote = Self::answered(answered).await?;
        Self::replaced(session)?;
        Ok(CodexAnswer { id: session.id.clone(), sdp: remote })
    }

    async fn answered(answered: oneshot::Receiver<std::result::Result<String, String>>) -> Result<String> {
        match tokio::time::timeout(ANSWER_MS, answered).await {
            Ok(Ok(Ok(sdp))) => Ok(sdp),
            Ok(Ok(Err(message))) => Err(Error::system(message)),
            Ok(Err(_)) => Err(Error::system("Codex didn't answer.")),
            Err(_) => Err(Error::system("Codex didn't answer in time.")),
        }
    }

    /// Starts a short, zero-tool, read-only WebRTC voice session solely to preview a Codex voice.
    /// Uses a receive-only offer from the client (no microphone needed) and auto-stops after 25 seconds.
    pub async fn start_preview(self: &Arc<Self>, sdp: String, voice: Option<String>) -> Result<CodexAnswer> {
        let id = format!("codex-preview-{}", bk_base::uuid());
        let session = Arc::new(Session { id: id.clone(), chat_id: None, preview: true, on_close: None, run: Mutex::new(Run::default()) });
        self.sessions.lock().insert(id, session.clone());
        match self.begin_isolated(&session, sdp, voice, PREVIEW_VOICE_RULES).await {
            Ok(answer) => Ok(answer),
            Err(error) => {
                self.log(&format!("Codex voice preview: {}", error.message()));
                let (this, session) = (self.clone(), session.clone());
                tokio::spawn(async move { this.stop(&session).await });
                Err(error)
            }
        }
    }

    /// A session for computer use: a read-only thread with no tools, whose channel the host holds
    /// itself. Never the person's own call. `on_close` hears it end. Giving up on the answer ends it.
    pub async fn computer(self: &Arc<Self>, sdp: String, instructions: String, on_close: Closed) -> Result<CodexAnswer> {
        let id = format!("codex-computer-{}", bk_base::uuid());
        let session = Arc::new(Session { id: id.clone(), chat_id: None, preview: false, on_close: Some(on_close), run: Mutex::new(Run::default()) });
        self.sessions.lock().insert(id, session.clone());
        let mut unfinished = Unfinished(Some((self.clone(), session.clone())));
        match self.begin_isolated(&session, sdp, None, &instructions).await {
            Ok(answer) => {
                unfinished.0 = None;
                Ok(answer)
            }
            Err(_) => Err(Error::system("The signed-in ChatGPT account did not start a real-time computer session.")),
        }
    }

    /// Ends a computer session. Any other id is ignored.
    pub fn stop_computer(self: &Arc<Self>, id: &str) {
        let Some(session) = self.sessions.lock().get(id).cloned() else { return };
        if session.on_close.is_some() {
            let this = self.clone();
            tokio::spawn(async move { this.stop(&session).await });
        }
    }

    /// A zero-tool, read-only negotiation: a voice sample, or computer use (`session.on_close`).
    async fn begin_isolated(self: &Arc<Self>, session: &Arc<Session>, sdp: String, voice: Option<String>, instructions: &str) -> Result<CodexAnswer> {
        let computer = session.on_close.is_some();
        let dir = Self::work_dir("botkins-voice-preview-").await?;
        session.run.lock().dir = Some(dir.clone());
        let peer = self.connector.connect().await?;
        session.run.lock().peer = Some(peer.clone());
        let (tell, answered) = oneshot::channel();
        let answer: Answer = Arc::new(Mutex::new(Some(tell)));
        self.watch(
            session,
            &peer,
            &answer,
            Watching { transcripts: false, ended_text: "Codex ended the voice preview.", closed_text: "Codex closed the voice preview.", label: " preview" },
        );
        peer.on_request(Arc::new(|_, _| Box::pin(async { Err((-32601, "Voice previews have no tools.".to_owned())) })));
        self.watch_exit(session, &peer);
        Self::initialize(&peer).await.map_err(peer_error)?;
        if computer {
            let account = peer.request("account/read", json!({"refreshToken": false}), Duration::from_secs(15)).await.map_err(peer_error)?;
            if account.at("account").text("type") != Some("chatgpt") {
                return Err(Error::system("Sign in with a ChatGPT subscription first."));
            }
        }
        let started = Self::start_thread(&peer, &dir, json!([]), instructions, computer).await.map_err(peer_error)?;
        let mut usable = false;
        if let Some(voice) = voice.as_deref().filter(|voice| !voice.is_empty()) {
            let fresh = self.voice_list.lock().as_ref().filter(|(at, _)| at.elapsed() < VOICES_FRESH_MS).map(|(_, list)| list.clone());
            match fresh {
                Some(list) => usable = list.iter().any(|item| item.text("id") == Some(voice)),
                None => {
                    let listed = peer.request("thread/realtime/listVoices", json!({}), Duration::from_secs(15)).await.ok();
                    let ids: Vec<String> = listed
                        .as_ref()
                        .map(|listed| listed.at("voices").list("v3").iter().filter_map(Value::as_str).filter(|id| !id.is_empty()).map(str::to_owned).collect())
                        .unwrap_or_default();
                    if !ids.is_empty() {
                        *self.voice_list.lock() = Some((Instant::now(), ids.iter().map(|id| json!({"id": id, "name": capitalized(id)})).collect()));
                    }
                    usable = ids.iter().any(|id| id == voice);
                }
            }
        }
        let thread = started.at("thread").text("id").filter(|id| !id.is_empty()).map(str::to_owned);
        let Some(thread) = thread else { return Err(Error::system("Codex didn't start a thread.")) };
        session.run.lock().thread_id = Some(thread.clone());
        let mut params = json!({
            "threadId": thread,
            "outputModality": if computer { "text" } else { "audio" },
            "transport": {"type": "webrtc", "sdp": sdp},
            "version": "v3",
            "includeStartupContext": false,
            "delegationAckFiller": false,
            "realtimeStartInstructions": instructions,
            "initialItems": [{"role": "developer", "text": instructions}],
        });
        if let (true, Some(voice)) = (usable, &voice) {
            params.put("voice", voice.clone());
        }
        peer.request("thread/realtime/start", params, Duration::from_secs(30)).await.map_err(peer_error)?;
        let remote = Self::answered(answered).await?;
        // A voice sample ends by itself; a computer session lasts as long as who drives it.
        if !computer {
            let (this, watched) = (self.clone(), session.clone());
            session.run.lock().watchdog = Some(tokio::spawn(async move {
                tokio::time::sleep(PREVIEW_MAX_MS).await;
                this.stop(&watched).await;
            }));
        }
        Ok(CodexAnswer { id: session.id.clone(), sdp: remote })
    }

    /// Puts words into a session's conversation outside a tool call, for the voice to act on: the
    /// bot's answer to a request that outlasted its tool call. False when the session is gone.
    pub async fn say_to(&self, id: &str, text: &str) -> bool {
        let Some(session) = self.sessions.lock().get(id).cloned() else { return false };
        let (peer, thread) = {
            let run = session.run.lock();
            if run.ended || session.on_close.is_some() {
                return false;
            }
            (run.peer.clone(), run.thread_id.clone())
        };
        let (Some(peer), Some(thread)) = (peer, thread) else { return false };
        match peer
            .request("thread/realtime/appendText", json!({"threadId": thread, "text": js::head(text, 8000), "role": "user"}), Duration::from_secs(15))
            .await
        {
            Ok(_) => true,
            Err(error) => {
                self.log(&format!("Codex voice: a later message wasn't taken: {}", error.message));
                false
            }
        }
    }

    /// Ends a session. Unknown ids are ignored.
    pub fn stop_session(self: &Arc<Self>, id: &str) {
        let Some(session) = self.sessions.lock().get(id).cloned() else { return };
        let this = self.clone();
        tokio::spawn(async move { this.stop(&session).await });
    }
}

/// The helper `Voice` asks: the same sessions, as the trait wants them.
pub struct Helper(pub Arc<CodexVoice>);

impl CodexHelper for Helper {
    fn signed_in(&self) -> bool {
        *self.0.signed.lock()
    }

    fn refresh(&self) -> BoxFuture<bool> {
        let voice = self.0.clone();
        Box::pin(async move {
            let signed = voice.connector.signed_in().await;
            *voice.signed.lock() = signed;
            signed
        })
    }

    fn voices(&self) -> BoxFuture<Result<Vec<Value>>> {
        let voice = self.0.clone();
        Box::pin(async move { Ok(voice.listed_voices().await) })
    }

    fn live(&self, request: CodexLive) -> BoxFuture<Result<CodexAnswer>> {
        let voice = self.0.clone();
        Box::pin(async move { voice.start(request).await })
    }

    fn preview(&self, sdp: String, voice: Option<String>) -> BoxFuture<Result<CodexAnswer>> {
        let this = self.0.clone();
        Box::pin(async move { this.start_preview(sdp, voice).await })
    }

    fn say(&self, id: &str, text: &str) -> BoxFuture<bool> {
        let (voice, id, text) = (self.0.clone(), id.to_owned(), text.to_owned());
        Box::pin(async move { voice.say_to(&id, &text).await })
    }

    fn end(&self, id: &str) {
        self.0.stop_session(id);
    }
}
