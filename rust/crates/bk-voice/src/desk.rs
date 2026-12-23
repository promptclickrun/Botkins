//! The desktop's own voice: Settings › Voice, the composer's microphone and Live Voice button, and
//! reading replies aloud. Everything that reaches a speech provider goes through [`Voice`], so this
//! computer and its paired phones share one set of choices and keys. This only shapes what the
//! page needs: plain data, never a key.
//!
//! A live session here belongs to a chat. The voice only talks: the one tool it has, `ask_bot`,
//! sends the request to the chat as the person's message, a normal turn with the chat's own history,
//! tools and approvals, and answers with the bot's reply cut to a length that suits speech. A turn
//! can outlast the tool call; the voice is then told what is going on, and told the reply when the
//! turn ends.
//!
//! Follows desktop/voicedesk.mjs (`VoiceDesk`, `lastReply`, `ASK_BOT`).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Args, BoxFuture, Call, Caller, Event, Listening, Workspace};
use bk_state::{Bot, Message, State};
use parking_lot::Mutex;
use tokio::sync::{Notify, oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::{
    history::VoiceTurns,
    live::{About, LiveRequest, Preview, PreviewRequest},
    providers::{Reading, Recording, Spoken},
    rules::{MAX_AUDIO, clean_bot_voice, effective_tts},
    speak::{ASK_BOT_DESCRIPTION, BotInfo, Heard, MAX_SPEAK, Notes, SPOKEN_REPLY, cut_for_speech, live_instructions, speakable, split_sentences},
    voice::Voice,
};

const FORMATS: [&str; 4] = ["wav", "m4a", "mp3", "webm"];
/// A request waits behind at most this many turns that were already running in the chat.
const MAX_WAITS: usize = 5;
const LIVE_CONTEXT_WAIT: Duration = Duration::from_millis(2000);
/// How long a tool call that comes in while a session starts waits for it to be known.
const SESSION_WAIT: Duration = Duration::from_secs(10);
/// A session that ended without saying so is not kept for ever.
const MOST_SESSIONS: usize = 64;

/// The one tool a live voice has. The voice only talks; the bot does the work, as a normal turn in the chat.
pub fn ask_bot() -> Value {
    json!({
        "name": "ask_bot",
        "description": ASK_BOT_DESCRIPTION,
        "parameters": {
            "type": "object",
            "properties": {"request": {"type": "string", "description": "The request, in the person's own words."}},
            "required": ["request"],
            "additionalProperties": false,
        },
    })
}

/// What only the app's shell can do on this computer.
pub trait Shell: Send + Sync {
    /// The system's own dictation, started into the focused text field (macOS only).
    fn dictate(&self);
    /// Allows (or stops allowing) the window peer-to-peer connections: a WebRTC live call needs UDP
    /// to the provider, and the window allows it only while a call is open.
    fn peer_to_peer(&self, _on: bool) {}
}

/// The app's bounded identity and user notes for a chat. A missing source, an error or a slow read
/// leaves the voice with the chat and the bot alone.
pub trait NotesSource: Send + Sync {
    /// `{ userName?, digest?, identity?, personality?, user? }`. `member` is a team member's id when the
    /// call is theirs: the owner's own notes are then left out.
    fn notes(&self, chat: String, bot: String, member: Option<String>) -> BoxFuture<Result<Value>>;
}

/// What reading a text aloud gives.
#[derive(Clone, Debug, PartialEq)]
pub enum Speech {
    /// The page speaks it with the system's voices.
    Device,
    /// The audio, in parts of up to 4,000 characters.
    Parts(Vec<Spoken>),
}

/// What to do for a line of the transcript: put it in the chat.
struct Record {
    chat: String,
    id: String,
    text: String,
    is_final: bool,
    author: Option<Map>,
    role: &'static str,
    after: Option<String>,
}

#[derive(Default)]
struct Lane {
    number: u64,
    /// In the order they came: key, what was heard, the provider's item.
    partial: Vec<(String, String, Option<String>)>,
    finished: HashSet<String>,
}

/// A request to the bot that outlasted its tool call.
struct Wait {
    /// What the bot said, once the turn is over.
    done: watch::Receiver<Option<String>>,
    inner: Mutex<WaitState>,
}

#[derive(Default)]
struct WaitState {
    reply: Option<String>,
    following: bool,
}

struct Entry {
    chat_id: String,
    own: bool,
    author: Option<Map>,
    speech: Option<VoiceTurns>,
    user: Option<Lane>,
    assistant: Option<Lane>,
    children: HashSet<String>,
    off_children: Option<Listening>,
    turn: Option<Arc<Wait>>,
}

impl Entry {
    fn new(chat_id: String, own: bool, author: Option<Map>) -> Self {
        Self { chat_id, own, author, speech: None, user: None, assistant: None, children: HashSet::new(), off_children: None, turn: None }
    }
}

#[derive(Default)]
struct Inner {
    /// Live sessions in the order they were noted.
    sessions: Vec<(String, Entry)>,
    starting: usize,
    starting_chat: Option<String>,
    waiters: HashMap<String, Vec<oneshot::Sender<()>>>,
}

impl Inner {
    fn at(&self, id: &str) -> Option<usize> {
        self.sessions.iter().position(|(known, _)| known == id)
    }

    fn entry(&mut self, id: &str) -> Option<&mut Entry> {
        self.sessions.iter_mut().find(|(known, _)| known == id).map(|(_, entry)| entry)
    }
}

/// What a desk is made with.
/// Who said a line, and how it is told.
#[derive(Clone, Copy, Debug)]
pub struct Said<'a> {
    /// "user" or "assistant"; others are left out.
    pub role: &'a str,
    /// The provider's id of the item the words belong to.
    pub item: Option<&'a str>,
    /// The words replace what was said of the item.
    pub replace: bool,
    /// The item has just begun.
    pub started: bool,
}

pub struct DeskOptions {
    pub voice: Arc<Voice>,
    pub ws: Weak<Workspace>,
    /// "darwin", "linux" or "win32".
    pub platform: &'static str,
    pub shell: Option<Arc<dyn Shell>>,
    pub notes: Option<Arc<dyn NotesSource>>,
    /// How long a tool call waits on the bot before the voice is told the bot is still at work, and the answer follows by `say`.
    pub handoff: Duration,
}

pub struct Desk {
    voice: Arc<Voice>,
    ws: Weak<Workspace>,
    platform: &'static str,
    shell: Option<Arc<dyn Shell>>,
    notes: Option<Arc<dyn NotesSource>>,
    handoff: Duration,
    inner: Mutex<Inner>,
    /// Told when any turn ends.
    ended: Notify,
    listening: Mutex<Option<Listening>>,
}

fn failure(text: impl Into<String>) -> Error {
    Error::new(text)
}

/// The bot's reply to a request, among `messages`: its last final message in the request's run. A
/// harness that left the reply marked as an update (no final message came after it) still has it
/// said: the last thing the bot wrote in that run, rather than nothing.
pub fn last_reply<'a>(messages: &'a [Message], run_id: Option<&str>, updates: bool) -> Option<&'a Message> {
    latest(messages.iter().rev(), run_id, updates)
}

fn latest<'a>(messages: impl Iterator<Item = &'a Message>, run_id: Option<&str>, updates: bool) -> Option<&'a Message> {
    // A voice's own transcript line has no run: it is never taken for the bot's written reply.
    let of_run = |message: &&Message| {
        message.role == "assistant"
            && !js::trim(message.words()).is_empty()
            && match run_id {
                Some(run) => message.run_id.as_deref() == Some(run),
                None => !message.extra.truthy("voiceId"),
            }
    };
    let mut fallback = None;
    for message in messages.filter(of_run) {
        if message.interim != Some(true) {
            return Some(message);
        }
        if updates && fallback.is_none() {
            fallback = Some(message);
        }
    }
    fallback
}

/// Resolve the speaker again after waiting for notes. The transcript formatter
/// stops the reverse walk at its character budget, before earlier pages load.
pub(crate) fn live_prompt(state: &State, chat_id: &str, bot_id: &str, notes: &Notes, location: Option<&crate::speak::Location>) -> Result<(Bot, String)> {
    let chat = bk_core::rules::chat(state, chat_id)?;
    let bot = state.bot(bot_id).ok_or_else(|| failure("That chat's bot is gone."))?;
    if chat.bot_id != bot.id && !chat.bot_ids.as_ref().is_some_and(|ids| ids.contains(&bot.id)) {
        return Err(failure("That bot isn't in this chat."));
    }
    let heard = chat.messages.iter().rev().filter(|message| message.extra.at("answer").text("kind") != Some("secure")).map(|message| Heard {
        role: &message.role,
        text: message.words(),
        interim: message.interim == Some(true),
        bot_id: message.bot_id.as_deref(),
    });
    let bots = state.bots().iter().map(|bot| (bot.id.clone(), bot.name.clone())).collect::<Vec<_>>();
    let instructions = live_instructions(
        BotInfo { name: Some(&bot.name), role: bot.role.as_deref(), instructions: bot.instructions.as_deref() },
        heard,
        &bots,
        notes,
        location,
    );
    Ok((bot.clone(), instructions))
}

impl Desk {
    pub fn new(options: DeskOptions) -> Arc<Self> {
        let DeskOptions { voice, ws, platform, shell, notes, handoff } = options;
        let desk = Arc::new(Self {
            voice,
            ws,
            platform,
            shell,
            notes,
            handoff,
            inner: Mutex::new(Inner::default()),
            ended: Notify::new(),
            listening: Mutex::new(None),
        });
        if let Some(ws) = desk.ws.upgrade() {
            // A request waits for the turn that is running in its chat: it is told when one ends.
            let weak = Arc::downgrade(&desk);
            let listening = ws.events.on(move |_, event| {
                if let (Some(desk), Event::Turn { .. }) = (weak.upgrade(), event) {
                    desk.ended.notify_waiters();
                }
            });
            *desk.listening.lock() = Some(listening);
        }
        desk
    }

    fn ws(&self) -> Result<Arc<Workspace>> {
        self.ws.upgrade().ok_or_else(|| failure("Voice isn't ready yet. Try again in a moment."))
    }

    /// Whether this computer has dictation of its own that Botkins can start.
    pub fn device_stt(&self) -> bool {
        self.platform == "darwin" && self.shell.is_some()
    }

    /// The choices (never a key), whether voice can be changed here, and what this computer does itself.
    pub async fn settings(self: &Arc<Self>) -> Value {
        self.voice.refresh_codex().await;
        let mut out = self.voice.settings();
        let problem = self.voice.locked();
        out.put("ready", problem.is_none());
        if let Some(problem) = problem {
            out.put("problem", problem);
        }
        out.put("device", json!({"stt": self.device_stt(), "tts": true}));
        out
    }

    pub async fn set(self: &Arc<Self>, patch: &Value) -> Result<Value> {
        let none = json!({});
        self.voice.set(if patch.is_null() { &none } else { patch })?;
        Ok(self.settings().await)
    }

    /// Saves (a string) or removes (null) a provider's key. The answer says only whether one is saved.
    pub async fn set_key(self: &Arc<Self>, provider: &Value, key: &Value) -> Result<Value> {
        if !key.is_null() && !key.as_str().is_some_and(|key| !js::trim(key).is_empty() && js::len(key) <= 4000) {
            return Err(failure("Paste the key to save it."));
        }
        self.voice.set_key(provider, &key.as_str().map_or(Value::Null, |key| json!(js::trim(key))))?;
        Ok(self.settings().await)
    }

    /// `model` (optional) is the one whose voices are wanted; without it the saved model counts.
    pub async fn options(&self, kind: &str, provider: &Value, model: Option<&Value>) -> Result<Value> {
        self.voice.options(kind, provider, model).await
    }

    /// Where a recording would go now: bound when dictation starts. As `transcribe` asks for it here:
    /// "This computer" falls back to an installed local model.
    pub fn stt_destination(&self) -> crate::providers::Destination {
        self.voice.stt_destination(true)
    }

    /// A recording made in the page, as text. `expect` is the destination the recording was bound to; it goes nowhere else.
    pub async fn transcribe(&self, bytes: Vec<u8>, format: &str, language: Option<&Value>, expect: Option<Value>) -> Result<String> {
        if bytes.is_empty() {
            return Err(failure("There was nothing to hear. Try again."));
        }
        if bytes.len() > MAX_AUDIO {
            return Err(failure("That recording is over 25 MB."));
        }
        if !FORMATS.contains(&format) {
            return Err(failure("That recording's format isn't supported."));
        }
        let language = language.filter(|language| language.as_str().is_some_and(|text| !text.is_empty())).cloned();
        let text = self.voice.transcribe(Recording { audio: bytes, format: format.to_owned(), language, fallback_local: true, expect }).await?;
        Ok(js::trim(&text).to_owned())
    }

    /// Text as speech. With "This computer" chosen the page speaks it with the system's voices;
    /// otherwise the audio, in parts of up to 4,000 characters.
    pub async fn speak(&self, text: &str, voice: Option<&Value>, speed: Option<&Value>, bot_id: Option<&str>) -> Result<Speech> {
        let words = speakable(text);
        if words.is_empty() {
            return Err(failure("There is nothing to read aloud."));
        }
        // A bot's own voice over the shared one: it may name another provider, or "This computer".
        let over = self.bot_voice(bot_id).map(|voice| voice.at("tts").clone()).filter(|tts| !tts.is_null());
        if effective_tts(&self.voice.data().tts, over.as_ref()).provider.as_str() == Some("device") {
            return Ok(Speech::Device);
        }
        if js::len(&words) > MAX_SPEAK * 10 {
            return Err(failure("That is too long to read aloud."));
        }
        let mut parts = Vec::new();
        for part in split_sentences(&words, MAX_SPEAK) {
            let reading = Reading {
                text: json!(part),
                voice: voice.filter(|voice| json::truthy(voice)).cloned(),
                speed: speed.filter(|speed| !speed.is_null()).cloned(),
                over: over.clone().filter(json::truthy),
                samples: false,
            };
            parts.push(self.voice.speak(reading).await?);
        }
        Ok(Speech::Parts(parts))
    }

    /// Previews a live voice before choosing it (audio clip for Gemini/OpenAI/ElevenLabs, recv-only WebRTC for Codex).
    pub async fn preview_live(&self, mut request: PreviewRequest, bot_id: Option<&str>) -> Result<Preview> {
        request.over = self.bot_voice(bot_id).map(|voice| voice.at("live").clone()).filter(json::truthy);
        self.voice.preview_live(request).await
    }

    /// True while this window has an active full live voice session.
    pub fn has_own_live(&self) -> bool {
        self.inner.lock().sessions.iter().any(|(_, entry)| entry.own)
    }

    /// A bot's own voice as saved on the bot (checked again here), or nothing. An unknown bot has none.
    pub fn bot_voice(&self, bot_id: Option<&str>) -> Option<Value> {
        let bot_id = bot_id.filter(|id| !id.is_empty())?;
        let ws = self.ws.upgrade()?;
        let state = ws.read();
        clean_bot_voice(state.bot(bot_id)?.extra.at("voice"))
    }

    /// Starts the system's dictation into the focused text field. `{ started: false }` where there is none.
    pub fn start_dictation(&self) -> Value {
        match (&self.shell, self.device_stt()) {
            (Some(shell), true) => {
                shell.dictate();
                json!({"started": true, "platform": self.platform})
            }
            _ => json!({"started": false, "platform": self.platform}),
        }
    }

    // ── Live voice ──────────────────────────────────────────────────────────────────────────────

    /// The app's bounded identity and user notes for this chat. A missing source, an error or a slow
    /// read leaves the voice with the chat and the bot alone.
    pub async fn live_notes(&self, chat: &str, bot: &str) -> Notes {
        self.live_notes_as(chat, bot, None).await
    }

    /// [`Self::live_notes`] for a team member's call.
    pub async fn live_notes_as(&self, chat: &str, bot: &str, member: Option<&str>) -> Notes {
        let Some(source) = &self.notes else { return Notes::default() };
        match tokio::time::timeout(LIVE_CONTEXT_WAIT, source.notes(chat.to_owned(), bot.to_owned(), member.map(str::to_owned))).await {
            Ok(Ok(notes)) if notes.is_object() => Notes::of(&notes),
            Ok(Ok(_)) | Err(_) => Notes::default(),
            Ok(Err(_)) => {
                self.voice.note("voice: the app's notes for a live call could not be read");
                Notes::default()
            }
        }
    }

    /// Opens a live session for a chat with its bot. `sdp` is the page's WebRTC offer (OpenAI and Codex).
    pub async fn start_live(self: &Arc<Self>, chat_id: &str, sdp: Option<&str>) -> Result<Value> {
        let ws = self.ws()?;
        let (chat, bot_id) = {
            let state = ws.read();
            let chat = bk_core::rules::chat(&state, chat_id)?;
            let bot_id =
                if chat.bot_id.is_empty() { chat.bot_ids.as_ref().and_then(|ids| ids.first()).cloned().unwrap_or_default() } else { chat.bot_id.clone() };
            (chat.id.clone(), bot_id)
        };
        {
            // The Codex helper names the bot to its voice.
            let mut inner = self.inner.lock();
            inner.starting_chat = Some(chat.clone());
            inner.starting += 1;
        }
        let made = async {
            let notes = self.live_notes(&chat, &bot_id).await;
            let (bot, instructions) = live_prompt(&ws.read(), &chat, &bot_id, &notes, None)?;
            let request = LiveRequest {
                sdp: sdp.filter(|sdp| !sdp.is_empty()).map(|sdp| json!(sdp)),
                instructions: Some(json!(instructions)),
                tools: Some(json!([ask_bot()])),
                about: Some(About { chat_id: Some(chat.clone()), bot_id: Some(bot.id.clone()), bot_name: Some(bot.name.clone()), ..About::default() }),
                over: clean_bot_voice(bot.extra.at("voice")).map(|voice| voice.at("live").clone()).filter(json::truthy),
                ..LiveRequest::default()
            };
            let session = self.voice.live(request).await?;
            let id = session.text("id").unwrap_or("").to_owned();
            {
                let mut inner = self.inner.lock();
                match inner.entry(&id) {
                    Some(entry) => {
                        entry.chat_id = chat.clone();
                        entry.own = true;
                    }
                    None => inner.sessions.push((id.clone(), Entry::new(chat.clone(), true, None))),
                }
            }
            // Turned off before the call was in the list: `turn_off` could not tell the window about it.
            if let Err(off) = ws.require_ai_sharing() {
                self.end_live(&id).await;
                return Err(off);
            }
            Ok::<Value, Error>(session)
        }
        .await;
        {
            let mut inner = self.inner.lock();
            inner.starting -= 1;
            // Tool calls that came in while it started: their session is known now, or never will be.
            for (_, list) in inner.waiters.drain() {
                for waiting in list {
                    let _ = waiting.send(());
                }
            }
        }
        let mut session = made?;
        session.put("tools", json!([ask_bot()]));
        Ok(session)
    }

    /// Told by the Codex helper which chat a session it started is for. A phone's session starts in
    /// the link, not here, and its tool calls still arrive on this computer: this is how they find
    /// their chat. A chat that isn't one of this workspace's is not taken.
    pub async fn note_session(&self, session_id: &str, chat_id: &Value, author: Option<Map>) -> bool {
        let Some(ws) = self.ws.upgrade() else { return false };
        let Some(chat_id) = chat_id.as_str().filter(|chat| ws.read().chat(chat).is_some()) else { return false };
        if session_id.is_empty() {
            return false;
        }
        // One live session per chat: drop any previous session mapped to this chat before recording the new one.
        let old: Vec<String> = self
            .inner
            .lock()
            .sessions
            .iter()
            .filter(|(known, entry)| known != session_id && entry.chat_id == chat_id)
            .map(|(known, _)| known.clone())
            .collect();
        for id in old {
            self.forget(&id).await;
        }
        let mut inner = self.inner.lock();
        // The window's own session is one that is being started here, for this chat, right now.
        let own = author.is_none() && inner.starting > 0 && inner.starting_chat.as_deref() == Some(chat_id);
        let entry = Entry::new(chat_id.to_owned(), own, author);
        match inner.at(session_id) {
            Some(at) => inner.sessions[at].1 = entry,
            None => inner.sessions.push((session_id.to_owned(), entry)),
        }
        while inner.sessions.len() > MOST_SESSIONS {
            inner.sessions.remove(0);
        }
        for waiting in inner.waiters.remove(session_id).unwrap_or_default() {
            let _ = waiting.send(());
        }
        true
    }

    /// True for a session this window started (not one the link started for a phone).
    pub fn is_own(&self, session_id: &str) -> bool {
        self.inner.lock().sessions.iter().any(|(known, entry)| known == session_id && entry.own)
    }

    /// The chat of a session, if it is one this desk knows.
    pub fn chat_of(&self, session_id: &str) -> Option<String> {
        self.inner.lock().sessions.iter().find(|(known, _)| known == session_id).map(|(_, entry)| entry.chat_id.clone())
    }

    /// Codex and the window send deltas or whole revisions, sometimes interleaved across speakers.
    pub async fn heard(&self, id: &str, text: &str, is_final: bool, said: Said<'_>) {
        let Some(record) = self.plan_line(id, text, is_final, said) else { return };
        self.record(record).await;
    }

    fn plan_line(&self, id: &str, text: &str, is_final: bool, said: Said<'_>) -> Option<Record> {
        let Said { role, item, replace, started } = said;
        let role: &'static str = match role {
            "user" => "user",
            "assistant" => "assistant",
            _ => return None,
        };
        let ws = self.ws.upgrade()?;
        let (chat_id, author) = {
            let inner = self.inner.lock();
            let entry = &inner.sessions.iter().find(|(known, _)| known == id)?.1;
            (entry.chat_id.clone(), entry.author.clone())
        };
        {
            let state = ws.read();
            state.chat(&chat_id)?;
            if let Some(member) = author.as_ref().and_then(|author| author.text("memberId"))
                && !ws.people(&state).in_chat(&chat_id, member)
            {
                return None;
            }
        }
        let mut inner = self.inner.lock();
        let entry = inner.entry(id)?;
        let turns = entry.speech.get_or_insert_with(|| VoiceTurns::new(id));
        let lane = if role == "user" {
            entry.user.get_or_insert_with(|| Lane { number: 1, ..Lane::default() })
        } else {
            entry.assistant.get_or_insert_with(|| Lane { number: 1, ..Lane::default() })
        };
        let named = item.filter(|item| !item.is_empty() && js::len(item) <= 128);
        let key = named.map_or_else(|| lane.number.to_string(), |item| format!("item-{item}"));
        if lane.finished.contains(&key) && !(role == "assistant" && is_final && replace) {
            return None;
        }
        if started {
            if role == "user" {
                turns.start(&key);
            } else {
                turns.output(&key);
            }
            if text.is_empty() {
                return None;
            }
        }
        let previous = lane.partial.iter().find(|(known, _, _)| *known == key).map_or("", |(_, text, _)| text.as_str());
        let combined = if is_final {
            if text.is_empty() { previous.to_owned() } else { text.to_owned() }
        } else if replace {
            text.to_owned()
        } else {
            format!("{previous}{text}")
        };
        let words = js::head(&combined, 32_000).to_owned();
        if js::trim(&words).is_empty() {
            return None;
        }
        let voice_id = if role == "user" { turns.input(&key) } else { format!("{id}:assistant-{key}") };
        let after = if role == "assistant" { turns.output(&key).after_voice_id } else { None };
        if is_final {
            lane.partial.retain(|(known, _, _)| *known != key);
            if named.is_some() {
                lane.finished.insert(key.clone());
            } else {
                lane.number += 1;
            }
            if role == "assistant" {
                turns.finish_output(&key);
            }
        } else {
            let item = item.map(str::to_owned);
            match lane.partial.iter_mut().find(|(known, _, _)| *known == key) {
                Some(found) => *found = (key, words.clone(), item),
                None => lane.partial.push((key, words.clone(), item)),
            }
        }
        Some(Record { chat: chat_id, id: voice_id, text: words, is_final, author, role, after })
    }

    /// Puts a line in the chat, as the engine's `recordVoiceLine` does.
    async fn record(&self, record: Record) {
        let Some(ws) = self.ws.upgrade() else { return };
        let Record { chat, id, text, is_final, author, role, after } = record;
        let mut options = Map::new();
        if role == "assistant" {
            options.insert("role".to_owned(), json!("assistant"));
            if let Some(after) = after {
                options.insert("afterVoiceId".to_owned(), json!(after));
            }
        }
        let call = Call {
            ws: ws.clone(),
            method: "recordVoiceLine".into(),
            args: Args(vec![json!(chat), json!(id), json!(text), json!(is_final), author.map_or(Value::Null, Value::Object), Value::Object(options)]),
            caller: Caller::local(),
            cancel: CancellationToken::new(),
        };
        if let Err(error) = ws.call(call).await {
            self.voice.note(&format!("voice: a line could not be kept in the chat: {}", error.message()));
        }
    }

    /// A session is over. Keep the last words even if the provider has not sent a final.
    pub async fn forget(&self, session_id: &str) {
        let (partial, off) = {
            let mut inner = self.inner.lock();
            let Some(at) = inner.at(session_id) else { return };
            let entry = &mut inner.sessions[at].1;
            let off = entry.off_children.take();
            let mut partial: Vec<(&'static str, String, Option<String>)> = Vec::new();
            for (role, lane) in [("user", &entry.user), ("assistant", &entry.assistant)] {
                for (_, text, item) in lane.iter().flat_map(|lane| lane.partial.iter()) {
                    partial.push((role, text.clone(), item.clone()));
                }
            }
            (partial, off)
        };
        if let (Some(off), Some(ws)) = (off, self.ws.upgrade()) {
            ws.events.off(off);
        }
        for (role, text, item) in partial {
            self.heard(session_id, &text, true, Said { role, item: item.as_deref(), replace: false, started: false }).await;
        }
        let mut inner = self.inner.lock();
        if let Some(at) = inner.at(session_id) {
            inner.sessions.remove(at);
        }
    }

    /// The session's chat. A tool call can come in (from Codex) just before `start_live` has returned.
    async fn session_of(&self, session_id: &str) -> Result<()> {
        let waiting = {
            let mut inner = self.inner.lock();
            if inner.at(session_id).is_none() && inner.starting > 0 {
                let (tell, wait) = oneshot::channel();
                inner.waiters.entry(session_id.to_owned()).or_default().push(tell);
                Some(wait)
            } else {
                None
            }
        };
        if let Some(wait) = waiting {
            let _ = tokio::time::timeout(SESSION_WAIT, wait).await;
        }
        if self.inner.lock().at(session_id).is_none() {
            return Err(failure("That live voice session has ended."));
        }
        Ok(())
    }

    /// Runs a tool the live voice called. `ask_bot` sends the request to the chat as the person's
    /// message, a normal turn with the chat's own history, tools and approvals, and resolves with the
    /// bot's reply, cut to a length that suits speech.
    pub async fn live_tool(self: &Arc<Self>, session_id: &str, name: &str, args: &Value) -> Result<String> {
        self.session_of(session_id).await?;
        if name != "ask_bot" {
            return Err(failure("The voice asked for a tool it doesn't have."));
        }
        let ws = self.ws()?;
        let (chat_id, author) = {
            let inner = self.inner.lock();
            let entry = &inner.sessions.iter().find(|(known, _)| known == session_id).ok_or_else(|| failure("That live voice session has ended."))?.1;
            (entry.chat_id.clone(), entry.author.clone())
        };
        if let Some(member) = author.as_ref().and_then(|author| author.text("memberId"))
            && !ws.people(&ws.read()).in_chat(&chat_id, member)
        {
            return Err(failure("This chat is no longer shared with you."));
        }
        let bot_name = {
            let state = ws.read();
            let chat = bk_core::rules::chat(&state, &chat_id)?;
            let bot_id =
                if chat.bot_id.is_empty() { chat.bot_ids.as_ref().and_then(|ids| ids.first()).cloned().unwrap_or_default() } else { chat.bot_id.clone() };
            state.bot(&bot_id).map_or_else(|| "The bot".to_owned(), |bot| bot.name.clone())
        };
        let said = |args: &Value| -> String {
            let asked = [args.at("request"), args.at("message")].into_iter().find(|value| !value.is_null()).cloned().unwrap_or_else(|| json!(""));
            js::string(&asked)
        };
        let correction = js::trim(&said(args)).to_owned();
        let current = ws.active.get(&chat_id);
        if !correction.is_empty()
            && js::len(&correction) <= 4000
            && !correction.starts_with('/')
            && author.is_none()
            && let Some(current) = current.filter(|turn| turn.state().more.truthy("computerSteer"))
        {
            let voice_id = self.claim(session_id).unwrap_or_default();
            let mut options = Map::new();
            options.insert("delivery".to_owned(), json!("steer"));
            options.insert("voiceId".to_owned(), json!(voice_id));
            let sent = ws.engine().submit(&ws, &chat_id, &correction, options);
            if let Ok(sent) = sent {
                let _ = sent.finished().await;
            }
            let received = ws.read().chat(&chat_id).is_some_and(|chat| {
                chat.messages.iter().any(|message| {
                    message.extra.text("voiceId") == Some(voice_id.as_str())
                        && message.extra.truthy("computerSteer")
                        && message.extra.text("steeredRunId") == Some(current.run_id.as_str())
                })
            });
            return Ok(if received {
                "The active computer task received your correction. Wait for the result before describing what changed.".to_owned()
            } else {
                "The chat received your message. Check the screen before continuing.".to_owned()
            });
        }
        // A request from earlier in this session: its reply is waiting to be said, or it is still under way.
        let earlier = self.inner.lock().sessions.iter().find(|(known, _)| known == session_id).and_then(|(_, entry)| entry.turn.clone());
        if let Some(turn) = earlier {
            let reply = turn.inner.lock().reply.clone();
            if let Some(text) = reply {
                self.clear_turn(session_id, &turn);
                return Ok(text);
            }
            return self.follow(session_id, turn, &bot_name).await;
        }
        let request = js::head(js::trim(&said(args)), 32_000).to_owned();
        if request.is_empty() {
            return Ok("The request was empty.".to_owned());
        }
        let voice_id = self.claim(session_id).unwrap_or_default();
        let mut waits = 0;
        let (before, run_id, over) = loop {
            if ws.active.has(&chat_id) {
                if waits >= MAX_WAITS {
                    return Err(failure("The bot is still busy. Try again in a moment."));
                }
                // The turn that is running ends, or a moment passes.
                let ended = self.ended.notified();
                if ws.active.has(&chat_id) {
                    let _ = tokio::time::timeout(Duration::from_millis(500), ended).await;
                }
                waits += 1;
                continue;
            }
            let before = ws.read().chat(&chat_id).map_or(0, |chat| chat.messages.len());
            let mut options = Map::new();
            options.insert("voiceId".to_owned(), json!(voice_id));
            if let Some(author) = &author {
                options.insert("author".to_owned(), Value::Object(author.clone()));
            }
            match ws.engine().send(&ws, &chat_id, &request, options) {
                Ok(sent) => {
                    let run = sent.run.clone().or_else(|| {
                        let state = ws.read();
                        let chat = state.chat(&chat_id)?;
                        chat.messages
                            .iter()
                            .rfind(|message| message.extra.text("voiceId") == Some(voice_id.as_str()))
                            .or_else(|| chat.messages.iter().nth(before))
                            .and_then(|message| message.run_id.clone())
                    });
                    break (before, run, sent.over);
                }
                // Another message started the chat in between: wait for it, then send.
                Err(_) if ws.active.has(&chat_id) && waits < MAX_WAITS => {
                    waits += 1;
                }
                Err(error) => return Err(error),
            }
        };
        let (tell, done) = watch::channel(None);
        let turn = Arc::new(Wait { done, inner: Mutex::new(WaitState::default()) });
        {
            let ws = ws.clone();
            let (chat_id, run_id, bot_name) = (chat_id.clone(), run_id.clone(), bot_name.clone());
            tokio::spawn(async move {
                let ended = match over {
                    Some(mut over) => match over.wait_for(Option::is_some).await {
                        Ok(ended) => ended.clone().unwrap_or(Ok(())),
                        Err(_) => Ok(()),
                    },
                    None => Ok(()),
                };
                let text = match ended {
                    Ok(()) => reply_of(&ws, &chat_id, before, run_id.as_deref(), &bot_name),
                    Err(error) => format!("{bot_name} couldn't do that: {}", cut_for_speech(&speakable(error.message()), 300)),
                };
                let _ = tell.send(Some(text));
            });
        }
        {
            let mut inner = self.inner.lock();
            if let Some(entry) = inner.entry(session_id) {
                entry.turn = Some(turn.clone());
            }
        }
        if let Some(run_id) = run_id {
            self.follow_children(session_id, &chat_id, &run_id, &bot_name);
        }
        self.follow(session_id, turn, &bot_name).await
    }

    fn claim(&self, session_id: &str) -> Option<String> {
        let mut inner = self.inner.lock();
        let entry = inner.entry(session_id)?;
        Some(entry.speech.get_or_insert_with(|| VoiceTurns::new(session_id)).claim())
    }

    fn clear_turn(&self, session_id: &str, turn: &Arc<Wait>) {
        let mut inner = self.inner.lock();
        if let Some(entry) = inner.entry(session_id)
            && entry.turn.as_ref().is_some_and(|known| Arc::ptr_eq(known, turn))
        {
            entry.turn = None;
        }
    }

    /// A subagent or a teammate the bot started for this request can finish after the turn, and the
    /// bot then answers in a turn of its own. That answer is for the voice too: it is said when that
    /// turn ends, for as long as the session lasts.
    fn follow_children(self: &Arc<Self>, id: &str, chat_id: &str, request_run: &str, bot_name: &str) {
        let Some(ws) = self.ws.upgrade() else { return };
        let mut inner = self.inner.lock();
        let Some(entry) = inner.entry(id) else { return };
        entry.children.insert(request_run.to_owned());
        if entry.off_children.is_some() {
            return;
        }
        let (desk, id, chat_id, bot_name) = (Arc::downgrade(self), id.to_owned(), chat_id.to_owned(), bot_name.to_owned());
        let listening = ws.events.on(move |ws, event| {
            let Event::Turn { chat, run } = event else { return };
            let Some(desk) = desk.upgrade() else { return };
            if *chat != chat_id {
                return;
            }
            let speak = {
                let inner = desk.inner.lock();
                let Some((_, entry)) = inner.sessions.iter().find(|(known, _)| *known == id) else { return };
                let state = ws.read();
                let Some(run) = state.run(run) else { return };
                let child = run.extra.text("childOf");
                // A result that the bot answered with [SILENT], or with nothing to show, is not said.
                if !child.is_some_and(|child| entry.children.contains(child))
                    || run.extra.truthy("noOutput")
                    || run.extra.truthy("silent")
                    || run.status != "Completed"
                {
                    return;
                }
                let Some(chat) = state.chat(chat) else { return };
                latest(chat.messages.iter().rev(), Some(&run.id), true).map(|said| cut_for_speech(&speakable(said.words()), SPOKEN_REPLY))
            };
            if let Some(text) = speak {
                let (desk, id, bot_name) = (desk.clone(), id.clone(), bot_name.clone());
                tokio::spawn(async move {
                    desk.tell_voice(
                        &id,
                        &format!("{bot_name} has more on your earlier request: work it started has finished. Tell the person this, as {bot_name}: {text}"),
                    )
                    .await;
                });
            }
        });
        entry.off_children = Some(listening);
    }

    /// Puts words into a live session outside a tool call, for the voice to say. False when it can't be told.
    async fn tell_voice(&self, id: &str, text: &str) -> bool {
        if let Some(codex) = self.voice.adapter.codex()
            && codex.say(id, text).await
        {
            return true;
        }
        // The window's other sessions are told through the page, which holds their connection.
        self.is_own(id) && self.ws.upgrade().is_some_and(|ws| ws.host.window_send("live-voice", json!({"sessionId": id, "type": "say", "text": text})))
    }

    /// A request for the person that is waiting in a chat right now, or nothing.
    fn waiting_on(&self, chat_id: &str) -> Option<Value> {
        self.ws.upgrade()?.asks.views().into_iter().find(|request| request.text("chatId") == Some(chat_id))
    }

    /// Waits on a request to the bot with the voice: for its reply, or for the moment the voice should say something else.
    async fn follow(self: &Arc<Self>, id: &str, turn: Arc<Wait>, bot_name: &str) -> Result<String> {
        let ws = self.ws()?;
        let chat_id = self.chat_of(id).unwrap_or_default();
        // The bot stops for the person: a request that is there already, or the next one in this chat.
        let (found, mut asked) = tokio::sync::mpsc::unbounded_channel::<Value>();
        let listening = {
            if let Some(there) = self.waiting_on(&chat_id) {
                let _ = found.send(there);
            }
            let chat_id = chat_id.clone();
            ws.events.on(move |_, event| {
                if let Event::Request { view } = event
                    && view.text("chatId") == Some(chat_id.as_str())
                {
                    let _ = found.send((**view).clone());
                }
            })
        };
        let mut done = turn.done.clone();
        let outcome = tokio::select! {
            ended = done.wait_for(Option::is_some) => Outcome::Text(ended.ok().and_then(|text| text.clone()).unwrap_or_default()),
            Some(request) = asked.recv() => Outcome::Request(request),
            () = tokio::time::sleep(self.handoff) => Outcome::Long,
        };
        ws.events.off(listening);
        if let Outcome::Text(text) = outcome {
            self.clear_turn(id, &turn);
            return Ok(text);
        }
        // The turn goes on without this tool call. When it ends, the voice is told what the bot said.
        let first = {
            let mut state = turn.inner.lock();
            !std::mem::replace(&mut state.following, true)
        };
        if first {
            let (desk, id, turn, bot_name, mut done) = (self.clone(), id.to_owned(), turn.clone(), bot_name.to_owned(), turn.done.clone());
            tokio::spawn(async move {
                let Ok(text) = done.wait_for(Option::is_some).await.map(|text| text.clone().unwrap_or_default()) else { return };
                if !desk.is_current(&id, &turn) {
                    return;
                }
                let told = desk
                    .tell_voice(&id, &format!("{bot_name} has now answered the request from a moment ago. Tell the person this, as {bot_name}: {text}"))
                    .await;
                if !desk.is_current_turn(&id, &turn) {
                    return;
                }
                // A voice that couldn't be told gets the reply with its next call.
                if told {
                    desk.clear_turn(&id, &turn);
                } else {
                    turn.inner.lock().reply = Some(text);
                }
            });
        }
        if let Outcome::Request(request) = outcome {
            let what = cut_for_speech(&speakable(request.text("title").unwrap_or("")), 200);
            let lead = if request.text("kind") == Some("permission") {
                format!("{bot_name} needs your approval before it can go on")
            } else {
                format!("{bot_name} has a question for you")
            };
            return Ok(format!(
                "{lead}{} It is on screen in the chat, where you can answer it. I can't answer it for you. I will tell you what {bot_name} says once you have.",
                if what.is_empty() { ".".to_owned() } else { format!(": {what}") }
            ));
        }
        Ok(format!("{bot_name} is still working on it. I will tell you when it is done."))
    }

    fn is_current(&self, id: &str, _turn: &Arc<Wait>) -> bool {
        self.inner.lock().at(id).is_some()
    }

    fn is_current_turn(&self, id: &str, turn: &Arc<Wait>) -> bool {
        self.inner
            .lock()
            .sessions
            .iter()
            .find(|(known, _)| known == id)
            .and_then(|(_, entry)| entry.turn.as_ref())
            .is_some_and(|known| Arc::ptr_eq(known, turn))
    }

    pub async fn end_live(&self, session_id: &str) {
        self.forget(session_id).await;
        self.voice.end_live(session_id);
    }

    /// The person said that no provider gets anything more: every call and preview ends now, whoever holds it. The window
    /// has the connection of its own calls, so it is told, and lets go of the microphone.
    pub async fn turn_off(&self) {
        let own: Vec<String> = {
            let noted = self.inner.lock().sessions.iter().filter(|(_, entry)| entry.own).map(|(id, _)| id.clone()).collect::<Vec<_>>();
            let previews = self.voice.own_previews().into_iter().filter(|id| !noted.contains(id));
            noted.iter().cloned().chain(previews).collect()
        };
        let all: Vec<String> = self.inner.lock().sessions.iter().map(|(id, _)| id.clone()).collect();
        if let Some(ws) = self.ws.upgrade() {
            for id in &own {
                ws.host.window_send("live-voice", json!({"sessionId": id, "type": "ended", "reason": bk_core::ai_sharing::AI_OFF_HERE}));
            }
        }
        for id in all {
            self.end_live(&id).await;
        }
        self.voice.end_all_live();
    }

    /// Ends every live session (when the app quits).
    pub async fn close(&self) {
        let ids: Vec<String> = self.inner.lock().sessions.iter().map(|(id, _)| id.clone()).collect();
        for id in ids {
            self.end_live(&id).await;
        }
        if let (Some(listening), Some(ws)) = (self.listening.lock().take(), self.ws.upgrade()) {
            ws.events.off(listening);
        }
    }
}

enum Outcome {
    Text(String),
    Request(Value),
    Long,
}

/// What the voice says when the turn for its request is over.
fn reply_of(ws: &Arc<Workspace>, chat_id: &str, before: usize, run_id: Option<&str>, bot_name: &str) -> String {
    let state = ws.read();
    let run = run_id.and_then(|id| state.runs().iter().find(|run| run.chat_id == chat_id && run.id == id));
    // A turn that failed or stopped says why, not the update it gave on its way.
    let updates = run.is_none_or(|run| run.status == "Completed");
    if let Some(said) = state.chat(chat_id).and_then(|chat| latest(chat.messages.since(before).rev(), run_id, updates)) {
        return cut_for_speech(&speakable(said.words()), SPOKEN_REPLY);
    }
    // No reply: the run says why, when it knows.
    let why = run
        .filter(|run| run.status != "Completed")
        .and_then(|run| run.detail.as_deref())
        .filter(|detail| !detail.is_empty())
        .map(|detail| cut_for_speech(&speakable(detail), 300))
        .unwrap_or_default();
    if why.is_empty() { "The bot didn't answer that. Its reply, if any, is in the chat.".to_owned() } else { format!("{bot_name} couldn't finish that: {why}") }
}

#[cfg(test)]
mod transcript_tests {
    use super::*;
    use bk_core::{Headless, Opening};
    use bk_state::Chat;

    #[tokio::test]
    async fn live_prompts_leave_early_history_on_disk_and_omit_secure_receipts() {
        let dir = tempfile::tempdir().unwrap();
        let open = || {
            Workspace::open(Opening {
                dir: dir.path().into(),
                version: "test".into(),
                host: Arc::new(Headless::default()),
                scrub: None,
                closing: CancellationToken::new(),
            })
            .unwrap()
        };
        let ws = open();
        const TOTAL: usize = 10_000;
        {
            let mut state = ws.write();
            state.bots_mut().push(Bot { id: "b".into(), name: "Robin".into(), ..Default::default() });
            let mut messages: Vec<_> = (0..TOTAL)
                .map(|n| Message::new("user", format!("Recent line {n} about the walk we took on Saturday and the trail we mapped for next week."), n as i64))
                .collect();
            let mut receipt = Message::new("user", "sensitive fixture", TOTAL as i64);
            receipt.extra.insert("answer".into(), json!({"kind":"secure"}));
            messages.push(receipt);
            state.push_chat(Chat { id: "c".into(), bot_id: "b".into(), messages: messages.into(), ..Default::default() });
        }
        ws.store().stop().await.unwrap();
        drop(ws);
        let ws = open();
        let state = ws.read();
        let (_, prompt) = live_prompt(&state, "c", "b", &Notes::default(), None).unwrap();
        assert!(prompt.contains("Recent line 9999"));
        assert!(!prompt.contains("sensitive fixture"));
        assert!(!prompt.contains("Recent line 0 "));
        let rows = &state.chat("c").unwrap().messages;
        assert!(rows.loaded().all(|(at, _)| at > TOTAL - 512));
    }
}
