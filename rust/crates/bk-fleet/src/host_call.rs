//! The window's calls while a computer is in use, and the work bound to it: the other half of
//! `RemoteHosts` (`desktop/desktop/remotehosts.mjs`: `call`, `bind`, `bindHost`, `callHost`,
//! `uploadAttachment`, `screenRequest`). The state they work on is in [`crate::hosts`].
//!
//! A call goes to the computer only when a client may make it (the link's own list), is refused in
//! words otherwise, and a call that is the link's own on that computer goes by the link's name.

use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use bk_base::json::{Json, JsonMut, Map, Value, json, truthy};
use bk_base::{Error, Result, js};
use bk_linkclient::client::LinkClient;
use bk_linkclient::error::{ErrorCode, Failure};
use bk_linkclient::upload::UploadSource;
use futures_util::future::BoxFuture;
use regex::Regex;
use tokio_util::sync::CancellationToken;

use crate::hosts::{Host, Paused, RemoteHosts, Viewer, capabilities_of};
use crate::owner_calls::{OWNER_ONLY, OwnerAnswer, lenient_base64, owner_answer, owner_args, owner_route, update_host};
use crate::remote_dialogs::Bound;
use crate::remote_live::{Listener, LiveBound, Unsub};
use crate::view::{LINK_NAMES, blocked_sentence, phone_view, snapshot_of};

/// A computer that sends no capability list predates these: never send it Wallet details or shop grants.
const PRIVATE_WALLET_CAPABILITIES: [&str; 2] = ["wallet-profile-v1", "shop-wallet-v1"];
/// Calls that may carry bots to install.
const INSTALLS_BOTS: [&str; 9] = [
    "saveSkill",
    "addSkillFolderAt",
    "skills.upload",
    "market.skillInstall",
    "market.packInstall",
    "saveMcpServer",
    "importMcpServers",
    "mcpCatalog.add",
    "mcpCatalog.addMail",
];

/// What a call gave back. Sound comes as bytes, as the window takes it; the rest is JSON.
#[derive(Clone, Debug, PartialEq)]
pub enum Answer {
    /// An answer as JSON (`Null` for nothing).
    Value(Value),
    /// A heard sample: `{ audio, format, source }`.
    Sample { audio: Vec<u8>, format: Value, source: Value },
    /// Speech read aloud: `{ parts: [{ audio, format }] }`.
    Speech { audio: Vec<u8>, format: Value },
    /// A live voice preview: `{ kind: "audio", audio, format }`.
    Preview { audio: Vec<u8>, format: Value },
}

impl Answer {
    /// The answer as JSON, its sound as base64 text.
    pub fn into_json(self) -> Value {
        let b64 = |audio: &[u8]| Value::String(STANDARD.encode(audio));
        match self {
            Self::Value(value) => value,
            Self::Sample { audio, format, source } => json!({ "audio": b64(&audio), "format": format, "source": source }),
            Self::Speech { audio, format } => json!({ "parts": [{ "audio": b64(&audio), "format": format }] }),
            Self::Preview { audio, format } => json!({ "kind": "audio", "audio": b64(&audio), "format": format }),
        }
    }
}

/// Which connection a bound call is about.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Current,
    Pooled,
    /// A voice call with a computer of the unified view: a short loss of the connection doesn't end it.
    Call,
}

/// The computer in use now, held for work that waits on the person (a file dialog, a confirmation):
/// `call` sends to that computer and its session only, and refuses once the window has moved to another
/// computer or reconnected, so what the person chose for one computer never reaches another.
pub struct BoundHost {
    hosts: RemoteHosts,
    host_id: String,
    name: String,
    serial: u64,
    capabilities: Vec<String>,
    kind: Kind,
}

fn text_of(value: Option<&Value>) -> String {
    value.filter(|held| !held.is_null()).map(js::string).unwrap_or_default()
}

fn arg(args: &[Value], at: usize) -> Value {
    args.get(at).cloned().unwrap_or(Value::Null)
}

fn is_caps(parts: &Map, name: &str) -> bool {
    capabilities_of(parts).is_some_and(|caps| caps.iter().any(|cap| cap == name))
}

fn unknown_batch() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)unknown method|not supported|not allowed|unsupported|not a function|can't be done from a phone").expect("a fixed pattern")
    })
}

fn older_host() -> &'static Regex {
    static RE: std::sync::OnceLock<Regex> = std::sync::OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)doesn't support that yet|can't be done from a phone|unknown method").expect("a fixed pattern"))
}

/// What of a computer's parts a call reads, and the connection it goes over.
struct View {
    client: Arc<LinkClient>,
    parts: Map,
    state: &'static str,
    pooled: bool,
    serial: u64,
    voice_serial: u64,
}

impl RemoteHosts {
    fn view_of(&self, host_id: &str) -> Option<View> {
        let state = self.inner.state.lock();
        let (slot, pooled) = match state.pool_slot(host_id) {
            Some(slot) => (slot, true),
            None if state.current.as_deref() == Some(host_id) => (state.active.as_ref()?, false),
            None => return None,
        };
        // Only what a call reads: the rest of a computer's state can be large.
        let mut parts = Map::new();
        for key in ["meta", "improvement", "voice", "bots", "chats", "tasks", "credentials"] {
            if let Some(value) = slot.parts.get(key) {
                parts.insert(key.to_owned(), value.clone());
            }
        }
        Some(View { client: slot.client.clone(), parts, state: slot.state, pooled, serial: slot.serial, voice_serial: slot.voice_serial })
    }

    fn still_active(&self, host_id: &str, pooled: bool, serial: u64) -> bool {
        let state = self.inner.state.lock();
        if pooled {
            state.pool_slot(host_id).is_some_and(|slot| slot.serial == serial)
        } else {
            state.current.as_deref() == Some(host_id) && state.active.as_ref().is_some_and(|slot| slot.serial == serial)
        }
    }

    /// One of the window's calls while a host is in use: sent to the host when a client may make it (the
    /// link's own list), refused in words otherwise.
    pub async fn call(&self, name: &str, args: Vec<Value>) -> Result<Answer> {
        let current = {
            let state = self.inner.state.lock();
            state.active.as_ref().and(state.current.clone())
        };
        let Some(current) = current else { return Err(Error::new("No other computer is in use.")) };
        self.call_host(&current, name, args).await
    }

    /// The computer in use now, held for work that waits on the person.
    pub fn bind(&self) -> Result<Arc<BoundHost>> {
        let (host_id, serial, caps) = {
            let state = self.inner.state.lock();
            match (&state.current, &state.active) {
                (Some(id), Some(slot)) => (id.clone(), slot.serial, capabilities_of(&slot.parts).unwrap_or_default()),
                _ => return Err(Error::new("No other computer is in use.")),
            }
        };
        let name = self.find(&host_id)?.name;
        Ok(Arc::new(BoundHost { hosts: self.clone(), host_id, name, serial, capabilities: caps, kind: Kind::Current }))
    }

    /// Binds a specific connected pooled remote host (used by unified-mode remote dialogs like usage exports).
    pub fn bind_host(&self, host_id: &str) -> Result<Arc<BoundHost>> {
        if host_id.is_empty() {
            return Err(Error::new("No other computer is in use."));
        }
        let held = {
            let state = self.inner.state.lock();
            state.pool_slot(host_id).filter(|slot| slot.state == "online").map(|slot| (slot.serial, capabilities_of(&slot.parts).unwrap_or_default()))
        };
        let Some((serial, caps)) = held else {
            let name = self.inner.state.lock().host(host_id).map_or_else(|| "That computer".to_owned(), |host| host.name.clone());
            return Err(Error::new(format!("{name} is not connected right now.")));
        };
        let name = self.inner.state.lock().host(host_id).map(|host| host.name.clone()).unwrap_or_default();
        Ok(Arc::new(BoundHost { hosts: self.clone(), host_id: host_id.to_owned(), name, serial, capabilities: caps, kind: Kind::Pooled }))
    }

    /// [`bind_host`](Self::bind_host) for a voice call: it lasts as long as this computer stays paired and in the view.
    pub fn bind_call(&self, host_id: &str) -> Result<Arc<BoundHost>> {
        let held = self.bind_host(host_id)?;
        Ok(Arc::new(BoundHost {
            hosts: self.clone(),
            host_id: held.host_id.clone(),
            name: held.name.clone(),
            serial: held.serial,
            capabilities: held.capabilities.clone(),
            kind: Kind::Call,
        }))
    }

    /// Calls a method on a specific connected remote host (either in the unified pool or the one in use).
    pub fn call_host(&self, host_id: &str, name: &str, args: Vec<Value>) -> BoxFuture<'static, Result<Answer>> {
        self.call_host_with(host_id, name, args, None)
    }

    /// [`call_host`](Self::call_host) with sound to send (`transcribe`).
    pub fn call_host_with(&self, host_id: &str, name: &str, args: Vec<Value>, audio: Option<Vec<u8>>) -> BoxFuture<'static, Result<Answer>> {
        let (me, host_id, name) = (self.clone(), host_id.to_owned(), name.to_owned());
        Box::pin(async move { me.route_call(host_id, name, args, audio).await })
    }

    async fn route_call(&self, host_id: String, name: String, mut args: Vec<Value>, audio: Option<Vec<u8>>) -> Result<Answer> {
        let host = self.find(&host_id)?;
        let Some(view) = self.view_of(&host_id) else { return Err(Error::new(format!("{} is not connected right now.", host.name))) };
        let (client, parts, state) = (view.client.clone(), &view.parts, view.state);
        let value = |value: Value| Ok(Answer::Value(value));
        if name == "createTopicChannel" || name == "updateTopicChannel" {
            if state != "online" {
                return Err(Error::new(format!("{} is not connected right now.", host.name)));
            }
            if !is_caps(parts, "topic-channel-v1") {
                return Err(Error::new(update_host(&host.name)));
            }
        }
        if name == "improvementRead" || name == "improvementMutate" {
            let owner = parts.get("meta").and_then(|meta| meta.get("you")).and_then(|you| you.get("kind")).and_then(Value::as_str) == Some("owner");
            if host.member || !owner {
                return Err(Error::new(OWNER_ONLY));
            }
            if !is_caps(parts, "continuous-improvement-v1") {
                return Err(Error::new(update_host(&host.name)));
            }
            let kept = parts.get("improvement").and_then(|improvement| improvement.get("hostId")).filter(|id| truthy(id));
            if state != "online" || kept.is_none() || kept != args.first().and_then(|first| first.get("hostId")) {
                return Err(Error::new("Reconnect to the original computer to use Following up."));
            }
        }
        if INSTALLS_BOTS.contains(&name.as_str()) && args.iter().any(|item| item.get("bots").is_some()) && !is_caps(parts, "install-bots-v1") {
            return Err(Error::new(update_host(&host.name)));
        }
        // The people in a chat: the other computer's link keeps them, and each chat it sends says who was invited.
        if name == "chatPeople" {
            let chat = parts.get("chats").and_then(Value::as_array).and_then(|chats| chats.iter().find(|item| item.get("id") == args.first()));
            let created = chat.and_then(|chat| chat.get("createdBy")).filter(|held| !held.is_null()).cloned().unwrap_or(json!("owner"));
            let invited = chat.and_then(|chat| chat.get("invited")).filter(|held| held.is_array()).cloned().unwrap_or(json!([]));
            return value(json!({ "createdBy": created, "invited": invited }));
        }
        if name == "savedCredentials" {
            // The paired host already sends its owner the picker entries over the sealed link. Only that
            // host can resolve a selected reference when it receives the approval.
            let entries = parts.get("credentials").filter(|held| held.is_array());
            let Some(entries) = entries.filter(|_| !host.member && state == "online") else {
                return Err(Error::new("The paired host’s saved credentials are unavailable."));
            };
            return value(json!({ "entries": entries }));
        }
        // A bot's own voice ("bot-voice-v1"): the card reads the shared choices the host sends this person.
        if name == "voiceSettings" {
            let Some(voice) = parts.get("voice").filter(|voice| truthy(voice)) else {
                return Err(Error::new(format!("{} doesn't share its voice settings with this person.", host.name)));
            };
            let mut shown = match voice {
                Value::Object(map) => map.clone(),
                _ => Map::new(),
            };
            shown.insert("ready".into(), json!(true));
            // "This computer" for speech means the computer the person is at.
            shown.insert("device".into(), json!({ "stt": (self.inner.options.local_stt)(), "tts": true }));
            return value(Value::Object(shown));
        }
        if name == "speak" {
            let text = arg(&args, 0);
            let options = match args.get(1) {
                Some(Value::Object(map)) => map.clone(),
                _ => Map::new(),
            };
            let shared = parts.get("voice").filter(|voice| truthy(voice));
            let own = parts
                .get("bots")
                .and_then(Value::as_array)
                .and_then(|bots| bots.iter().find(|bot| bot.get("id") == options.get("botId")))
                .and_then(|bot| bot.get("voice"))
                .and_then(|voice| self.inner.options.voice.clean_bot_voice(voice))
                .and_then(|voice| voice.get("tts").cloned());
            // "This computer" is the voice for the bot (or for everyone): the window reads it with its own.
            let Some(shared) = shared else { return value(json!({ "device": true })) };
            let provider = self.inner.options.voice.tts_provider(shared.get("tts").unwrap_or(&Value::Null), own.as_ref());
            if provider.as_str() == Some("device") {
                return value(json!({ "device": true }));
            }
            let mut sent = Map::new();
            sent.insert("text".into(), text);
            for (key, held) in options {
                sent.insert(key, held);
            }
            let spoken = self.call_host(&host_id, "link.voice.speak", vec![Value::Object(sent)]).await?.into_json();
            let audio = lenient_base64(&text_of(spoken.get("audio")));
            return Ok(Answer::Speech { audio, format: spoken.get("format").cloned().unwrap_or(Value::Null) });
        }
        if name == "previewLiveVoice" {
            let options = match args.first() {
                Some(held) if held.is_object() || held.is_array() => held.clone(),
                _ => json!({}),
            };
            let result = self.call_host(&host_id, "link.voice.previewLive", vec![options]).await?.into_json();
            if result.get("kind").and_then(Value::as_str) == Some("audio") {
                let audio = lenient_base64(&text_of(result.get("audio")));
                return Ok(Answer::Preview { audio, format: result.get("format").cloned().unwrap_or(Value::Null) });
            }
            return value(result);
        }
        // The owner's own device does what the other computer's own window does.
        if let Some(owned) = owner_route(&name) {
            return self.owner_call(&host, &view, &name, &args, &owned, audio).await;
        }
        let name = LINK_NAMES.iter().find(|(from, _)| *from == name).map_or(name, |(_, to)| (*to).to_owned());
        if !name.starts_with("link.") && !bk_methods::methods::is_remote_method(&name) {
            return Err(Error::new(blocked_sentence(&name, host.member, &host.name)));
        }
        if state == "revoked" {
            return Err(Error::new(format!("{} no longer knows this computer. Pair again to use it.", host.name)));
        }
        if bk_team::settings_sync::is_computer_use_settings_call(&name, &args) || bk_team::settings_sync::requires_avatar_capability(&name, &args) {
            let member = parts.get("meta").and_then(|meta| meta.get("you")).and_then(|you| you.get("kind")).and_then(Value::as_str) == Some("member");
            if host.member || member {
                return Err(Error::new(OWNER_ONLY));
            }
            if state != "online" {
                return Err(Error::new(format!("{} is not connected right now.", host.name)));
            }
            if bk_team::settings_sync::requires_avatar_capability(&name, &args) && !is_caps(parts, bk_team::settings_sync::AVATAR_MODEL_CAP) {
                return Err(Error::new(update_host(&host.name)));
            }
            if bk_team::settings_sync::requires_computer_use_model_capability(&name, &args) && !is_caps(parts, bk_team::settings_sync::COMPUTER_USE_MODEL_CAP) {
                return Err(Error::new(update_host(&host.name)));
            }
        }
        if name == "models" && !args.is_empty() {
            args = match &args[0] {
                Value::Object(raw) => {
                    let mut rest = raw.clone();
                    rest.shift_remove("hostId");
                    let has_options = !rest.is_empty();
                    let caps = capabilities_of(parts);
                    if has_options && caps.as_ref().is_some_and(|caps| !caps.iter().any(|cap| cap == "models-refresh-v1")) {
                        if rest.get("refresh") == Some(&Value::Bool(true)) {
                            return Err(Error::new(update_host(&host.name)));
                        }
                        if rest.get("computerUse") == Some(&Value::Bool(true)) { vec![json!({ "computerUse": true })] } else { Vec::new() }
                    } else if has_options {
                        vec![Value::Object(rest)]
                    } else {
                        Vec::new()
                    }
                }
                _ => Vec::new(),
            };
        }
        if name == "providerCliSetup" && !is_caps(parts, "provider-cli-setup-v1") {
            return Err(Error::new(update_host(&host.name)));
        }
        if name == "updateProviderCli" && capabilities_of(parts).is_some_and(|caps| !caps.iter().any(|cap| cap == "provider-cli-update-v1")) {
            return Err(Error::new(update_host(&host.name)));
        }
        if name == "markChatsRead" {
            return self.mark_chats_read(&host, &view, &host_id, &args).await;
        }
        let attachments = args.get(2).and_then(|options| options.get("attachments")).and_then(Value::as_array).filter(|list| !list.is_empty()).cloned();
        if name == "send"
            && let Some(attachments) = attachments
        {
            if !is_caps(parts, "uploads-v1") {
                return Err(Error::new(format!("{} can't receive file attachments yet. Update Botkins there.", host.name)));
            }
            let mut uploaded = Vec::new();
            for item in &attachments {
                uploaded.push(self.upload_attachment(&host, &client, item).await?);
            }
            let mut options = args[2].as_object().cloned().unwrap_or_default();
            options.insert("attachments".into(), Value::Array(uploaded));
            args = vec![arg(&args, 0), arg(&args, 1), Value::Object(options)];
        }
        let task = args.first().filter(|task| task.is_object());
        if name == "saveTask"
            && let Some(task) = task
            && task.get("attachments").and_then(Value::as_array).is_some_and(|list| !list.is_empty())
        {
            args = self.save_task_args(&host, &view, &client, task).await?;
        }
        client.call(&name, args).await.map(Answer::Value).map_err(|error| {
            if error.code == ErrorCode::Offline { Error::new(format!("{} can't be reached right now.", host.name)) } else { Error::new(error.message) }
        })
    }

    /// A task's attachments: those the computer already has stay, the rest are uploaded.
    async fn save_task_args(&self, host: &Host, view: &View, client: &Arc<LinkClient>, task: &Value) -> Result<Vec<Value>> {
        let tasks = view.parts.get("tasks").and_then(Value::as_array);
        let existing = task.get("id").filter(|id| truthy(id)).and_then(|id| tasks.and_then(|tasks| tasks.iter().find(|held| held.get("id") == Some(id))));
        let held: Vec<&Value> =
            existing.and_then(|task| task.get("attachments")).and_then(Value::as_array).map(|list| list.iter().collect()).unwrap_or_default();
        let held_paths: Vec<Option<&str>> = held.iter().map(|item| item.get("path").and_then(Value::as_str)).collect();
        let path_of = |item: &Value| match item {
            Value::String(path) => Some(path.clone()),
            other => other.get("path").and_then(Value::as_str).map(str::to_owned),
        };
        let items = task.get("attachments").and_then(Value::as_array).cloned().unwrap_or_default();
        let needs_upload = items.iter().any(|item| path_of(item).is_some_and(|path| !held_paths.contains(&Some(path.as_str()))));
        if needs_upload && !is_caps(&view.parts, "uploads-v1") {
            return Err(Error::new(format!("{} can't receive file attachments yet. Update Botkins there.", host.name)));
        }
        let mut resolved = Vec::new();
        for item in &items {
            match path_of(item).filter(|path| held_paths.contains(&Some(path.as_str()))) {
                Some(path) => resolved
                    .push(held.iter().find(|held| held.get("path").and_then(Value::as_str) == Some(path.as_str())).map_or(Value::Null, |held| (*held).clone())),
                None => resolved.push(self.upload_attachment(host, client, item).await?),
            }
        }
        let mut next = task.as_object().cloned().unwrap_or_default();
        next.insert("attachments".into(), Value::Array(resolved));
        Ok(vec![Value::Object(next)])
    }

    async fn owner_call(
        &self,
        host: &Host,
        view: &View,
        name: &str,
        args: &[Value],
        owned: &crate::owner_calls::OwnerRoute,
        audio: Option<Vec<u8>>,
    ) -> Result<Answer> {
        if host.member && !owned.shared {
            return Err(Error::new(OWNER_ONLY));
        }
        if view.state == "revoked" {
            return Err(Error::new(format!("{} no longer knows this computer. Pair again to use it.", host.name)));
        }
        let missing = match capabilities_of(&view.parts) {
            Some(caps) => !caps.iter().any(|cap| cap == owned.capability),
            None => PRIVATE_WALLET_CAPABILITIES.contains(&owned.capability),
        };
        if missing {
            return Err(Error::new(update_host(&host.name)));
        }
        let voice_before = view.voice_serial;
        let sent = owner_args(name, args, audio.as_deref())?;
        let answer = view.client.call(&owned.name, sent).await.map_err(|error| {
            if error.code == ErrorCode::Offline {
                return Error::new(format!("{} can't be reached right now.", host.name));
            }
            Error::new(if older_host().is_match(&error.message) { update_host(&host.name) } else { error.message })
        })?;
        let host_id = host.id.clone();
        let (pooled, serial) = (view.pooled, view.serial);
        let me = self.clone();
        let answered = owner_answer(name, answer, move |next: &str, next_args: Vec<Value>| -> BoxFuture<'static, Result<Value>> {
            let (me, host_id, next) = (me.clone(), host_id.clone(), next.to_owned());
            Box::pin(async move {
                // A voice change comes back as the computer's next voice part: wait a moment for it, then read it.
                if next == "voiceSettings" {
                    let mut waited = 0;
                    while waited < 3000 && me.voice_serial(&host_id, pooled, serial) == Some(voice_before) {
                        tokio::time::sleep(Duration::from_millis(50)).await;
                        waited += 50;
                    }
                    return Ok(me.call_host(&host_id, "voiceSettings", Vec::new()).await?.into_json());
                }
                let value = me.call_host(&host_id, &next, next_args).await?.into_json();
                Ok(if next == "link.host.status" { phone_view(&value) } else { value })
            })
        })
        .await?;
        let shown = |value: Value| if owned.name.starts_with("link.host.") { phone_view(&value) } else { value };
        Ok(match answered {
            OwnerAnswer::Value(value) => Answer::Value(shown(value)),
            OwnerAnswer::Nothing => Answer::Value(Value::Null),
            OwnerAnswer::Sample { audio, format, source } => Answer::Sample { audio, format, source },
        })
    }

    fn voice_serial(&self, host_id: &str, pooled: bool, serial: u64) -> Option<u64> {
        let state = self.inner.state.lock();
        let slot = if pooled { state.pool_slot(host_id) } else { state.active.as_ref().filter(|slot| slot.host_id == host_id) };
        slot.filter(|slot| slot.serial == serial).map(|slot| slot.voice_serial)
    }

    /// Marks chats read in batches, or one by one on a computer that doesn't take a batch.
    async fn mark_chats_read(&self, host: &Host, view: &View, host_id: &str, args: &[Value]) -> Result<Answer> {
        let mut ids: Vec<String> = Vec::new();
        for id in args.first().and_then(Value::as_array).into_iter().flatten() {
            if let Some(id) = id.as_str().filter(|id| !id.is_empty())
                && !ids.iter().any(|held| held == id)
            {
                ids.push(id.to_owned());
            }
        }
        let nothing = Ok(Answer::Value(Value::Null));
        if ids.is_empty() {
            return nothing;
        }
        let format_error = |error: &bk_linkclient::error::LinkError| {
            if error.code == ErrorCode::Offline { format!("{} can't be reached right now.", host.name) } else { error.message.clone() }
        };
        let alive = || self.still_active(host_id, view.pooled, view.serial);
        let mut fallback = !is_caps(&view.parts, "mark-chats-read-v1");
        if !fallback {
            for (at, batch) in ids.chunks(bk_methods::methods::MAX_MARK_CHATS_READ).enumerate() {
                if !alive() {
                    return nothing;
                }
                if let Err(error) = view.client.call("markChatsRead", vec![json!(batch)]).await {
                    if !alive() {
                        return nothing;
                    }
                    let message = format_error(&error);
                    if at == 0 && unknown_batch().is_match(&message) {
                        fallback = true;
                        break;
                    }
                    return Err(Error::new(message));
                }
            }
            if !fallback {
                return nothing;
            }
        }
        let mut errors: Vec<String> = Vec::new();
        for id in &ids {
            if !alive() {
                return nothing;
            }
            if let Err(error) = view.client.call("setChatFlags", vec![json!(id), json!({ "unread": false })]).await {
                if !alive() {
                    return nothing;
                }
                let message = format_error(&error);
                if crate::view::is_skipped_mark_read_error(&message) {
                    continue;
                }
                errors.push(message);
            }
        }
        match errors.len() {
            0 => nothing,
            1 => Err(Error::new(errors.remove(0))),
            count => {
                let mut unique: Vec<&String> = Vec::new();
                for message in &errors {
                    if !unique.contains(&message) {
                        unique.push(message);
                    }
                }
                let shown: Vec<&str> = unique.iter().take(3).map(|message| message.as_str()).collect();
                Err(Error::new(format!("Couldn't mark {count} chats as read: {}", shown.join("; "))))
            }
        }
    }

    /// Uploads a local file from this computer to a paired remote host via chunked `link.upload`.
    pub(crate) async fn upload_attachment(&self, host: &Host, client: &Arc<LinkClient>, item: &Value) -> Result<Value> {
        let path = match item {
            Value::String(path) => Some(path.as_str()),
            other => other.get("path").and_then(Value::as_str),
        };
        let Some(path) = path.filter(|path| !path.is_empty() && Path::new(path).is_absolute()) else {
            return Err(Error::new("Attachments need a full file path."));
        };
        let given = item.get("name").and_then(Value::as_str).filter(|name| !js::trim(name).is_empty());
        let base = Path::new(path).file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
        let display = bk_methods::names::safe_name(given.map_or(base.as_str(), js::trim));
        let Ok(info) = tokio::fs::metadata(path).await else { return Err(Error::new(format!("Attachment not found: {display}"))) };
        if info.is_dir() {
            return Err(Error::new(format!("Folders can't be uploaded to {} ({display}). Attach individual files instead.", host.name)));
        }
        if !info.is_file() {
            return Err(Error::new(format!("Only regular files can be uploaded to {} ({display}).", host.name)));
        }
        if info.len() == 0 {
            return Err(Error::new(format!("\"{display}\" is empty and can't be uploaded.")));
        }
        let file = tokio::fs::File::open(path).await.map_err(|error| Error::system(error.to_string()))?;
        let id = bk_base::uuid();
        let cancel = CancellationToken::new();
        let source = Arc::new(FileSource {
            name: display.clone(),
            size: info.len(),
            id: id.clone(),
            file: tokio::sync::Mutex::new(file),
            cancel: cancel.clone(),
            hosts: self.clone(),
            host_id: host.id.clone(),
            paused: AtomicBool::new(false),
        });
        let sent = client.upload_file(source.clone()).await;
        source.on_paused(false);
        match sent {
            Ok(done) => {
                let named = done.get("name").and_then(Value::as_str).filter(|name| !name.is_empty()).unwrap_or(&display).to_owned();
                Ok(json!({ "name": named, "path": done.get("path").cloned().unwrap_or(Value::Null), "kind": "file" }))
            }
            Err(error) => Err(Error::new(if cancel.is_cancelled() {
                "Upload cancelled.".to_owned()
            } else {
                format!("Couldn't upload \"{display}\": {}", failure_text(&error))
            })),
        }
    }

    /// A screen viewer's operation (`link.screen.*`) on a computer in use, one viewer at a time.
    pub async fn screen_request(&self, host_id: &str, id: &str, operation: &str, args: Vec<Value>) -> Result<Value> {
        let held = {
            let state = self.inner.state.lock();
            state.slot_of(host_id).map(|slot| (slot.client.clone(), slot.serial, capabilities_of(&slot.parts)))
        };
        let Some((client, serial, caps)) = held else { return Err(Error::new("That computer is no longer selected.")) };
        let host = self.find(host_id)?;
        if host.member {
            return Err(Error::new("Only an owner device can view this computer."));
        }
        let valid = Regex::new(r"(?i)^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$").map_err(|error| Error::system(error.to_string()))?.is_match(id);
        if !valid {
            return Err(Error::new("Invalid screen viewer."));
        }
        let tab = operation == "tab";
        if tab && !caps.is_some_and(|caps| caps.iter().any(|cap| cap == "screen-tab-v1")) {
            return Err(Error::new(update_host(&host.name)));
        }
        let show = tab && args.first().and_then(Value::as_str) == Some("show");
        if operation == "start" || show {
            let cancel = CancellationToken::new();
            let (previous, stops) = {
                let mut state = self.inner.state.lock();
                let current = state.current.clone();
                let previous = self.stop_screen_state(&mut state, current);
                state.viewer =
                    Some(Viewer { host_id: host_id.to_owned(), id: id.to_owned(), serial, client: client.clone(), tab, tab_id: None, cancel: cancel.clone() });
                (previous, state.stops.get(host_id).map(|(_, stopping)| stopping.clone()))
            };
            let outcome: Result<Value> = async {
                if let Some(previous) = previous {
                    previous.await;
                }
                if let Some(stops) = stops {
                    stops.await;
                }
                if cancel.is_cancelled() {
                    return Err(Error::new("This operation was aborted"));
                }
                if tab {
                    let result = client
                        .call_with_signal("link.screen.tab", Some(&cancel), vec![json!("show"), json!({})])
                        .await
                        .map_err(|error| Error::new(error.message))?;
                    if let Some(viewer) = self.inner.state.lock().viewer.as_mut().filter(|viewer| viewer.id == id) {
                        viewer.tab_id = result.get("id").and_then(Value::as_str).map(str::to_owned);
                    }
                    return Ok(result);
                }
                client.call_with_signal("link.screen.info", Some(&cancel), Vec::new()).await.map_err(|error| Error::new(error.message))
            }
            .await;
            if outcome.is_err() && self.inner.state.lock().viewer.as_ref().is_some_and(|viewer| viewer.id == id) {
                self.stop_screen();
            }
            return outcome;
        }
        let viewer = {
            let state = self.inner.state.lock();
            state
                .viewer
                .as_ref()
                .filter(|viewer| viewer.id == id && viewer.serial == serial && viewer.tab == tab && viewer.host_id == host_id)
                .map(|viewer| (viewer.cancel.clone(), viewer.tab_id.clone()))
        };
        let Some((cancel, tab_id)) = viewer else {
            if operation == "stop" {
                return Ok(Value::Null);
            }
            return Err(Error::new("This screen viewer has closed."));
        };
        let call = |method: &'static str, values: Vec<Value>| {
            let (client, cancel) = (client.clone(), cancel.clone());
            async move { client.call_with_signal(method, Some(&cancel), values).await.map_err(|error| Error::new(error.message)) }
        };
        let first = arg(&args, 0);
        match operation {
            "tab" => {
                let said = args.get(1).and_then(|options| options.get("id")).and_then(Value::as_str);
                if tab_id.is_none() || said != tab_id.as_deref() {
                    return Err(Error::new("This browser viewer has closed."));
                }
                if first.as_str() == Some("stop") {
                    self.stop_screen();
                    return Ok(Value::Null);
                }
                call("link.screen.tab", vec![first, arg(&args, 1)]).await
            }
            "stop" => {
                self.stop_screen();
                Ok(Value::Null)
            }
            "frame" => call("link.screen.frame", vec![first]).await,
            "openVideo" => call("link.screen.video.open", vec![json!(id), first]).await,
            "readVideo" => call("link.screen.video.read", vec![json!(id), first]).await,
            "closeVideo" => call("link.screen.video.close", vec![json!(id)]).await,
            "input" => call("link.screen.input", vec![first, arg(&args, 1)]).await,
            _ => Err(Error::new("Unknown screen viewer action.")),
        }
    }
}

fn failure_text(failure: &Failure) -> String {
    failure.to_string()
}

/// A local file as the link's upload reads it.
struct FileSource {
    name: String,
    size: u64,
    id: String,
    file: tokio::sync::Mutex<tokio::fs::File>,
    cancel: CancellationToken,
    hosts: RemoteHosts,
    host_id: String,
    paused: AtomicBool,
}

#[async_trait]
impl UploadSource for FileSource {
    fn name(&self) -> &str {
        &self.name
    }

    fn size(&self) -> u64 {
        self.size
    }

    fn upload_id(&self) -> &str {
        &self.id
    }

    async fn read(&self, offset: u64, count: usize) -> std::result::Result<Vec<u8>, String> {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        let mut file = self.file.lock().await;
        file.seek(std::io::SeekFrom::Start(offset)).await.map_err(|error| error.to_string())?;
        let mut bytes = vec![0u8; count];
        let mut filled = 0;
        while filled < count {
            let read = file.read(&mut bytes[filled..]).await.map_err(|error| error.to_string())?;
            if read == 0 {
                break;
            }
            filled += read;
        }
        bytes.truncate(filled);
        Ok(bytes)
    }

    fn encode(&self, bytes: &[u8]) -> String {
        STANDARD.encode(bytes)
    }

    fn cancel(&self) -> Option<&CancellationToken> {
        Some(&self.cancel)
    }

    fn on_paused(&self, paused: bool) {
        self.paused.store(paused, Ordering::Release);
        let changed = {
            let mut state = self.hosts.inner.state.lock();
            if paused {
                if !state.paused.iter().any(|held| held.id == self.id) {
                    state.paused.push(Paused { id: self.id.clone(), host_id: self.host_id.clone(), cancel: self.cancel.clone() });
                }
                true
            } else {
                // `if (!this.pausedUploads.delete(id)) return`
                let before = state.paused.len();
                state.paused.retain(|held| held.id != self.id);
                state.paused.len() != before
            }
        };
        if changed {
            self.hosts.changed();
        }
    }
}

#[async_trait]
impl Bound for BoundHost {
    fn host_id(&self) -> String {
        self.host_id.clone()
    }

    fn still(&self) -> bool {
        match self.kind {
            Kind::Current => self.hosts.still_active(&self.host_id, false, self.serial),
            Kind::Call => self.hosts.still_active(&self.host_id, true, self.serial),
            Kind::Pooled => {
                let state = self.hosts.inner.state.lock();
                state.pool_slot(&self.host_id).is_some_and(|slot| slot.serial == self.serial && slot.state == "online")
            }
        }
    }

    async fn call(&self, method: &str, args: Vec<Value>) -> Result<Value> {
        if !Bound::still(self) {
            return Err(Error::new(match self.kind {
                Kind::Current => format!("You switched computers, so nothing was sent to {}. Try again.", self.name),
                Kind::Pooled | Kind::Call => format!("{} disconnected, so nothing was saved. Try again.", self.name),
            }));
        }
        Ok(self.hosts.call_host(&self.host_id, method, args).await?.into_json())
    }
}

impl LiveBound for BoundHost {
    fn name(&self) -> String {
        self.name.clone()
    }

    fn capabilities(&self) -> Vec<String> {
        self.capabilities.clone()
    }

    fn member_id(&self) -> Option<String> {
        let parts = self.parts()?;
        let you = parts.get("meta").and_then(|meta| meta.get("you"))?;
        let member = you.get("kind").and_then(Value::as_str) == Some("member");
        you.get("memberId").and_then(Value::as_str).filter(|_| member).map(str::to_owned)
    }

    fn chat(&self, chat_id: &str) -> Option<Value> {
        chat_of_call(&Value::Object(self.parts()?), chat_id)
    }

    fn follow(&self, chat_id: &str) {
        if !Bound::still(self) {
            return;
        }
        if self.kind != Kind::Current {
            return self.hosts.follow_chat(&self.host_id, chat_id);
        }
        let watching = self.hosts.inner.state.lock().active.as_ref().map(|slot| slot.watching.clone()).unwrap_or_default();
        if !watching.iter().any(|held| held == chat_id) {
            let mut next = vec![json!(chat_id)];
            next.extend(watching.into_iter().map(Value::String));
            self.hosts.watch(&next);
        }
    }

    fn on_change(&self, listener: Listener) -> Unsub {
        self.hosts.on_change(listener)
    }

    fn ai_off(&self) -> bool {
        self.parts().is_some_and(|parts| parts.get("settings").and_then(|settings| settings.get("aiSharing")).and_then(Value::as_str) == Some("deny"))
    }

    fn live_provider(&self, bot_id: &str) -> Option<String> {
        let parts = self.parts()?;
        let from_bot = parts
            .get("bots")
            .and_then(Value::as_array)
            .and_then(|bots| bots.iter().find(|bot| bot.get("id").and_then(Value::as_str) == Some(bot_id)))
            .and_then(|bot| bot.get("voice"))
            .and_then(|voice| self.hosts.inner.options.voice.clean_bot_voice(voice))
            .and_then(|voice| voice.get("live").and_then(|live| live.get("provider")).cloned());
        let shared = parts.get("voice").and_then(|voice| voice.get("live")).and_then(|live| live.get("provider")).cloned();
        [from_bot, shared].into_iter().flatten().find(truthy).and_then(|provider| provider.as_str().map(str::to_owned))
    }
}

/// [`LiveBound::chat`], from the parts that client holds.
fn chat_of_call(parts: &Value, chat_id: &str) -> Option<Value> {
    let state = snapshot_of(parts, &json!({}));
    let chat = state.get("chats")?.as_array()?.iter().find(|item| item.get("id").and_then(Value::as_str) == Some(chat_id))?;
    let bot = chat.get("botId").filter(|bot| !bot.is_null()).cloned().or_else(|| chat.get("botIds").and_then(|ids| ids.get(0)).cloned()).unwrap_or(Value::Null);
    let bot_name = state.list("bots").iter().find(|item| item.at("id") == &bot).and_then(|item| item.text("name"));
    let member = parts.at("meta").at("you").text("kind") == Some("member");
    let busy = state.at("settings").at("chatDisplay").text("busyDelivery");
    // A member who may not stop a turn can't interrupt one: their words wait.
    let may_stop = bk_team::roles::has_action(parts.at("team").at("me").at("role").at("perms"), "chats", "control");
    let delivery = if busy == Some("interrupt") && member && !may_stop { Some("queue") } else { busy };
    let mut out = Map::new();
    out.insert("botId".into(), bot.clone());
    out.set("botName", bot_name.map(|name| json!(name)));
    out.set("delivery", delivery.map(|way| json!(way)));
    out.insert("work".into(), work_of(&state, parts.at("live"), chat, chat_id));
    Some(Value::Object(out))
}

/// How many of a chat's newest messages and turns a voice call reads.
const RECENT_MESSAGES: usize = 512;
const RECENT_RUNS: usize = 64;

/// The chat as a voice call reads it (`snapshotOfState`), from that client's state and its live part.
fn work_of(state: &Value, live: &Value, chat: &Value, chat_id: &str) -> Value {
    let busy = state.at("streams").get(chat_id).is_some() || live.list("active").iter().any(|id| id.as_str() == Some(chat_id));
    let runs: Vec<Value> = state.list("runs").iter().filter(|run| run.text("chatId") == Some(chat_id)).take(RECENT_RUNS).cloned().collect();
    let messages = chat.list("messages");
    let skipped = messages.len().saturating_sub(RECENT_MESSAGES);
    let from = chat.at("loaded").at("from").as_u64().unwrap_or(0) + skipped as u64;
    let requests: Vec<Value> = state.list("requests").iter().filter(|request| request.text("chatId") == Some(chat_id)).cloned().collect();
    let mut work = Map::new();
    work.insert("busy".into(), json!(busy));
    if busy {
        work.set("run", runs.iter().find(|run| run.text("status") == Some("Working")).cloned());
        work.set("steerable", live.at("steerable").get(chat_id).filter(|steerable| steerable.is_boolean()).cloned());
    }
    work.insert("runs".into(), Value::Array(runs));
    work.insert("messages".into(), Value::Array(messages[skipped..].to_vec()));
    work.insert("from".into(), json!(from));
    work.insert("requests".into(), Value::Array(requests));
    work.set("queued", state.at("queued").get(chat_id).cloned());
    work.set("intent", state.at("intents").get(chat_id).filter(|intent| intent.is_string()).cloned());
    work.set("todos", chat.get("todos").cloned());
    Value::Object(work)
}

/// A short-lived view of the current authenticated desktop connection. Never serialize
/// the session or pending device requests into the window’s enrollment status.
pub struct DeviceContext {
    pub session: String,
    pub member: Option<String>,
    pub bots: std::collections::BTreeMap<String, String>,
    pub calendar: bool,
    pub requests: Vec<Value>,
}

impl BoundHost {
    pub fn device_context(&self, calendar_grant: Option<&str>) -> Option<DeviceContext> {
        use bk_team::roles;
        let state = self.hosts.inner.state.lock();
        let slot = state.active.as_ref()?;
        let host = state.host(&self.host_id)?;
        if self.kind != Kind::Current
            || state.is_unified()
            || state.current.as_deref() != Some(&self.host_id)
            || slot.serial != self.serial
            || slot.state != "online"
        {
            return None;
        }
        let session = slot.client.current_session_id()?;
        let meta = slot.parts.at("meta");
        let you = meta.at("you");
        let me = slot.parts.at("team").at("me");
        let role = me.at("role");
        let member = match you.text("kind") {
            Some("owner") if !host.member => None,
            Some("member")
                if host.member && me.yes("canEnrollDevices") && you.filled("memberId") == me.filled("memberId") && roles::can_use_private_device(role) =>
            {
                Some(you.filled("memberId")?.to_owned())
            }
            _ => return None,
        };
        let bots = slot
            .parts
            .list("bots")
            .iter()
            .filter(|bot| {
                !bot.yes("hidden")
                    && if member.is_some() {
                        roles::visible(role, bot.at("id"))
                    } else {
                        !bot.no("teamwork") && bot.filled("createdBy").is_none_or(|id| id == "owner")
                    }
            })
            .filter_map(|bot| Some((bot.filled("id")?.to_owned(), bot.filled("name")?.to_owned())))
            .collect();
        let requests = calendar_grant.map_or_else(Vec::new, |grant| {
            slot.parts
                .list("asks")
                .iter()
                .filter(|ask| {
                    ask.text("deviceId") == Some(&host.pairing.device_id)
                        && ask.text("desktopGrant") == Some(grant)
                        && ask.text("tool") == Some("phone_calendar_create_event")
                        && ask.yes("attended")
                        && ask.filled("person").unwrap_or("owner") == member.as_deref().unwrap_or("owner")
                })
                .cloned()
                .collect()
        });
        Some(DeviceContext { session, member, bots, calendar: meta.texts("capabilities").contains(&"desktop-calendar-create-v1"), requests })
    }

    /// Read just the identity and bot from the live session. Never fall back to a saved pairing
    /// or to a cached snapshot when a desktop is lending tools to this computer.
    pub fn sharing_with(&self, bot: &str) -> bool {
        let state = self.hosts.inner.state.lock();
        let Some(slot) = state.active.as_ref() else { return false };
        self.kind == Kind::Current
            && !state.is_unified()
            && state.current.as_deref() == Some(&self.host_id)
            && state.host(&self.host_id).is_some_and(|host| !host.member)
            && slot.serial == self.serial
            && slot.state == "online"
            && slot.parts.at("meta").at("you").text("kind") == Some("owner")
            && slot.parts.list("bots").iter().any(|item| {
                item.text("id") == Some(bot) && !item.yes("hidden") && !item.no("teamwork") && item.filled("createdBy").is_none_or(|id| id == "owner")
            })
    }

    /// That client's parts, while it is still the one in use: never another computer's.
    fn parts(&self) -> Option<Map> {
        if !Bound::still(self) {
            return None;
        }
        let state = self.hosts.inner.state.lock();
        let slot = match self.kind {
            Kind::Current => state.active.as_ref(),
            Kind::Pooled | Kind::Call => state.pool_slot(&self.host_id),
        };
        slot.map(|slot| slot.parts.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parts(you: Value, perms: Value) -> Value {
        json!({
            "meta": {"you": you},
            "team": {"me": {"role": {"perms": perms}}},
            "bots": [{"id": "pip", "name": "Pip"}],
            "chats": [{"id": "c", "botId": "pip"}],
            "chat:c": {"messages": [{"role": "user", "text": "Count the seedlings", "runId": "r1"}], "from": 40, "total": 41},
            "runs": [{"id": "r1", "chatId": "c", "status": "Working"}],
            "settings": {"chatDisplay": {"busyDelivery": "interrupt"}},
            "live": {"streams": {"c": ""}, "steerable": {"c": true}, "intents": {"c": "Counting"}, "requests": [{"id": "a", "chatId": "c", "kind": "permission"}, {"id": "b", "chatId": "other"}]},
        })
    }

    #[test]
    fn a_voice_call_reads_the_chat_as_that_client_has_it_and_a_member_who_cannot_stop_never_interrupts() {
        let owner = chat_of_call(&parts(json!({"kind": "owner"}), json!({})), "c").expect("the chat");
        assert_eq!((owner.text("botName"), owner.text("delivery")), (Some("Pip"), Some("interrupt")));
        let work = owner.at("work");
        assert_eq!((work.truthy("busy"), work.at("run").text("id"), work.at("from").as_u64()), (true, Some("r1"), Some(40)));
        assert_eq!((work.at("steerable").as_bool(), work.text("intent")), (Some(true), Some("Counting")));
        assert_eq!(work.list("requests").iter().filter_map(|request| request.text("id")).collect::<Vec<_>>(), ["a"]);
        assert_eq!(work.list("messages").len(), 1);

        let member = json!({"kind": "member", "memberId": "ana"});
        let held = chat_of_call(&parts(member.clone(), json!({"agents": ["view"], "chats": ["view"]})), "c").expect("the chat");
        assert_eq!(held.text("delivery"), Some("queue"));
        let allowed = chat_of_call(&parts(member, json!({"chats": ["view", "control"]})), "c").expect("the chat");
        assert_eq!(allowed.text("delivery"), Some("interrupt"));
        assert!(chat_of_call(&parts(json!({}), json!({})), "gone").is_none());
    }
}
