//! The desktop's own voice: Settings › Voice, the composer's microphone and Live Voice button, and
//! reading replies aloud. Everything that reaches a speech provider goes through [`Voice`], so this
//! computer and its paired phones share one set of choices and keys. This only shapes what the
//! page needs: plain data, never a key.
//!
//! A live session here belongs to a chat. The voice only talks: `ask_bot` sends the person's words to
//! the chat as a typed message goes, a normal turn with the chat's own history, tools and approvals,
//! or into the turn under way. `bot_status` and `stop_bot` are about the work under way. What the voice
//! is answered and told about that work is [`crate::call`]; this reads the chat and acts for it.
//!
//! Follows desktop/voicedesk.mjs (`VoiceDesk`, `ASK_BOT`).

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json};
use bk_core::{Args, BoxFuture, Call, Caller, Event, Listening, Sender, Workspace};
use bk_state::{Bot, Message, Run, State};
use bk_talk::keep_moving::sender_key;
use parking_lot::Mutex;
use tokio::{
    sync::{Notify, oneshot},
    task::AbortHandle,
    time::Instant,
};
use tokio_util::sync::CancellationToken;

use crate::{
    call::{CallHost, CallOptions, Floor, IDLE, Sending, Told, View, VoiceCall, Waiting, ask_wait, asks_for_person, call_instructions, call_tools, is_update},
    history::VoiceTurns,
    live::{About, LiveRequest, Preview, PreviewRequest},
    providers::{Reading, Recording, Spoken},
    rules::{MAX_AUDIO, clean_bot_voice, effective_tts},
    speak::{ASK_BOT_DESCRIPTION, BotInfo, Heard, MAX_SPEAK, Notes, live_instructions, speakable, split_sentences},
    voice::Voice,
};

const FORMATS: [&str; 4] = ["wav", "m4a", "mp3", "webm"];
/// How often a waiting tool call looks at the chat: a message taken into the turn has no event of its own.
const LOOK: Duration = Duration::from_millis(200);
const LIVE_CONTEXT_WAIT: Duration = Duration::from_millis(2000);
/// How long a tool call that comes in while a session starts waits for it to be known.
const SESSION_WAIT: Duration = Duration::from_secs(10);
/// A session that ended without saying so is not kept for ever.
const MOST_SESSIONS: usize = 64;

/// How a live voice hands work to the bot: a normal message in the chat.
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
    run: Option<String>,
}

#[derive(Default)]
struct Lane {
    number: u64,
    /// In the order they came: key, what was heard, the provider's item.
    partial: Vec<(String, String, Option<String>)>,
    finished: HashSet<String>,
}

/// The call that follows a session's chat, and what it listens with.
struct Follows {
    call: Arc<VoiceCall>,
    /// A ChatGPT voice would speak at once: what the app tells it waits here. The window holds its own sessions'
    /// words itself.
    floor: Option<Arc<Floor>>,
    listening: Listening,
    changes: AbortHandle,
}

impl Follows {
    fn end(self, ws: Option<Arc<Workspace>>) {
        if let Some(ws) = ws {
            ws.events.off(self.listening);
        }
        self.changes.abort();
        if let Some(floor) = self.floor {
            floor.end();
        }
        self.call.end();
    }
}

/// A line of a voice whose words are known and whose sound isn't.
struct Saying {
    since: Instant,
    /// When its last words came, and how much of it has come.
    word: Instant,
    length: usize,
}

impl Saying {
    /// How long its sound goes on after `now`: speech is about 15 characters a second, and its words can be complete before.
    fn rest(&self, now: Instant) -> Duration {
        Duration::from_millis(self.length as u64 * 65).saturating_sub(now.duration_since(self.since)).min(Duration::from_secs(20))
    }

    /// It got no more words, and its sound is over: the next words are another line, even if nothing ended this one.
    fn over(&self, now: Instant) -> bool {
        now >= self.word + IDLE && self.rest(now).is_zero()
    }
}

struct Entry {
    chat_id: String,
    own: bool,
    author: Option<Map>,
    /// The busy setting of the device that is spoken to, where it named one.
    delivery: Option<String>,
    /// The voice's provider, where it is known.
    provider: String,
    /// The person is driving ("voice-place-v1").
    drives: bool,
    speech: Option<VoiceTurns>,
    user: Option<Lane>,
    assistant: Option<Lane>,
    follows: Option<Follows>,
    /// What the ChatGPT voice is saying.
    saying: Option<Saying>,
}

impl Entry {
    fn new(chat_id: String, own: bool, author: Option<Map>) -> Self {
        Self {
            chat_id,
            own,
            author,
            delivery: None,
            provider: String::new(),
            drives: false,
            speech: None,
            user: None,
            assistant: None,
            follows: None,
            saying: None,
        }
    }

    /// Who speaks in a ChatGPT session, from the words as they are written down.
    fn speaking(&mut self, role: &str, text: &str, is_final: bool) {
        let Some(floor) = self.follows.as_ref().and_then(|follows| follows.floor.clone()) else { return };
        if role == "user" {
            return floor.person(!is_final);
        }
        let now = Instant::now();
        let mut saying = self.saying.take().filter(|saying| !saying.over(now)).unwrap_or(Saying { since: now, word: now, length: 0 });
        saying.word = now;
        saying.length = if is_final { saying.length.max(js::len(text)) } else { saying.length + js::len(text) };
        floor.voice(!is_final, saying.rest(now));
        if !is_final {
            self.saying = Some(saying);
        }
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
    /// The turn whose written reply the voice is now reading, when the window says.
    pub run_id: Option<&'a str>,
}

/// What a desk is made with.
pub struct DeskOptions {
    pub voice: Arc<Voice>,
    pub ws: Weak<Workspace>,
    /// "darwin", "linux" or "win32".
    pub platform: &'static str,
    pub shell: Option<Arc<dyn Shell>>,
    pub notes: Option<Arc<dyn NotesSource>>,
    /// How long a tool call waits on the bot before the voice is told the bot is still at work, and the answer follows
    /// when it is there. Without it, as long as the voice's provider allows ([`ask_wait`]).
    pub handoff: Option<Duration>,
}

pub struct Desk {
    voice: Arc<Voice>,
    ws: Weak<Workspace>,
    platform: &'static str,
    shell: Option<Arc<dyn Shell>>,
    notes: Option<Arc<dyn NotesSource>>,
    handoff: Option<Duration>,
    inner: Mutex<Inner>,
}

fn failure(text: impl Into<String>) -> Error {
    Error::new(text)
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
        Arc::new(Self { voice, ws, platform, shell, notes, handoff, inner: Mutex::new(Inner::default()) })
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
        let tools = || {
            let mut tools = vec![ask_bot()];
            tools.extend(call_tools());
            Value::Array(tools)
        };
        let made = async {
            let notes = self.live_notes(&chat, &bot_id).await;
            let (bot, mut instructions) = live_prompt(&ws.read(), &chat, &bot_id, &notes, None)?;
            // What is under way as the call starts.
            self.look(&chat, None, &mut |view| {
                for paragraph in call_instructions(&bot.name, view, true, false) {
                    instructions.push_str("\n\n");
                    instructions.push_str(&paragraph);
                }
            });
            let request = LiveRequest {
                sdp: sdp.filter(|sdp| !sdp.is_empty()).map(|sdp| json!(sdp)),
                instructions: Some(json!(instructions)),
                tools: Some(tools()),
                about: Some(About { chat_id: Some(chat.clone()), bot_id: Some(bot.id.clone()), bot_name: Some(bot.name.clone()), ..About::default() }),
                over: clean_bot_voice(bot.extra.at("voice")).map(|voice| voice.at("live").clone()).filter(json::truthy),
                ..LiveRequest::default()
            };
            let session = self.voice.live(request).await?;
            let id = session.text("id").unwrap_or("").to_owned();
            {
                let mut inner = self.inner.lock();
                if inner.at(&id).is_none() {
                    inner.sessions.push((id.clone(), Entry::new(chat.clone(), true, None)));
                }
                if let Some(entry) = inner.entry(&id) {
                    entry.chat_id = chat.clone();
                    entry.own = true;
                    entry.provider = session.text("provider").unwrap_or_default().to_owned();
                }
            }
            self.follow(&id);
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
        session.put("tools", tools());
        Ok(session)
    }

    /// Told by the Codex helper which chat a session it started is for. A phone's session starts in
    /// the link, not here, and its tool calls still arrive on this computer: this is how they find
    /// their chat. A chat that isn't one of this workspace's is not taken.
    pub async fn note_session(self: &Arc<Self>, session_id: &str, chat_id: &Value, author: Option<Map>, delivery: Option<&str>, drives: bool) -> bool {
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
        let (replaced, dropped) = {
            let mut inner = self.inner.lock();
            // The window's own session is one that is being started here, for this chat, right now.
            let own = author.is_none() && inner.starting > 0 && inner.starting_chat.as_deref() == Some(chat_id);
            let mut entry = Entry::new(chat_id.to_owned(), own, author);
            entry.delivery = delivery.filter(|delivery| !delivery.is_empty()).map(str::to_owned);
            entry.drives = drives;
            let replaced = match inner.at(session_id) {
                Some(at) => std::mem::replace(&mut inner.sessions[at].1, entry).follows,
                None => {
                    inner.sessions.push((session_id.to_owned(), entry));
                    None
                }
            };
            // A session that ended without saying so is not kept for ever.
            let over = inner.sessions.len().saturating_sub(MOST_SESSIONS);
            (replaced, inner.sessions.drain(..over).filter_map(|(_, entry)| entry.follows).collect::<Vec<_>>())
        };
        for follows in replaced.into_iter().chain(dropped) {
            follows.end(self.ws.upgrade());
        }
        self.follow(session_id);
        for waiting in self.inner.lock().waiters.remove(session_id).unwrap_or_default() {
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
        let Said { role, item, replace, started, run_id } = said;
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
        // Words the app gave the voice to say are nobody's in the chat, if a provider writes them down as the person's.
        if role == "user" && is_update(text) {
            return None;
        }
        let mut inner = self.inner.lock();
        let entry = inner.entry(id)?;
        entry.speaking(role, text, is_final);
        let turns = entry.speech.get_or_insert_with(|| VoiceTurns::new(id));
        if role == "assistant"
            && let Some(run) = run_id.filter(|run| !run.is_empty())
        {
            turns.tell(run);
        }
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
        let (after, run) = if role == "assistant" {
            let output = turns.output(&key);
            (output.after_voice_id, output.run_id)
        } else {
            (None, None)
        };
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
        Some(Record { chat: chat_id, id: voice_id, text: words, is_final, author, role, after, run })
    }

    /// Puts a line in the chat, as the engine's `recordVoiceLine` does.
    async fn record(&self, record: Record) {
        let Some(ws) = self.ws.upgrade() else { return };
        let Record { chat, id, text, is_final, author, role, after, run } = record;
        let mut options = Map::new();
        if role == "assistant" {
            options.insert("role".to_owned(), json!("assistant"));
            if let Some(after) = after {
                options.insert("afterVoiceId".to_owned(), json!(after));
            }
            if let Some(run) = run {
                options.insert("runId".to_owned(), json!(run));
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
        let (partial, follows) = {
            let mut inner = self.inner.lock();
            let Some(at) = inner.at(session_id) else { return };
            let entry = &mut inner.sessions[at].1;
            let follows = entry.follows.take();
            let mut partial: Vec<(&'static str, String, Option<String>)> = Vec::new();
            for (role, lane) in [("user", &entry.user), ("assistant", &entry.assistant)] {
                for (_, text, item) in lane.iter().flat_map(|lane| lane.partial.iter()) {
                    partial.push((role, text.clone(), item.clone()));
                }
            }
            (partial, follows)
        };
        if let Some(follows) = follows {
            follows.end(self.ws.upgrade());
        }
        for (role, text, item) in partial {
            self.heard(session_id, &text, true, Said { role, item: item.as_deref(), replace: false, started: false, run_id: None }).await;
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

    /// The chat as a call reads it, for a session that is only now being set up.
    pub(crate) fn look(self: &Arc<Self>, chat_id: &str, author: Option<Map>, then: &mut dyn FnMut(&View<'_>)) {
        Holder { desk: Arc::downgrade(self), session: String::new(), chat: chat_id.to_owned(), author, delivery: None, floor: None }.read(then);
    }

    // ── The bot's work during a call ([`crate::call`] decides; this reads and acts for it) ──────

    /// Follows the chat for a session, from its start to its end. The bot's work never depends on it.
    fn follow(self: &Arc<Self>, id: &str) {
        let Some(ws) = self.ws.upgrade() else { return };
        let (chat_id, author, delivery, provider, drives) = {
            let inner = self.inner.lock();
            let Some((_, entry)) = inner.sessions.iter().find(|(known, _)| known == id) else { return };
            if entry.follows.is_some() {
                return;
            }
            (entry.chat_id.clone(), entry.author.clone(), entry.delivery.clone(), entry.provider.clone(), entry.drives)
        };
        let name = {
            let state = ws.read();
            let Some(chat) = state.chat(&chat_id) else { return };
            let bot_id =
                if chat.bot_id.is_empty() { chat.bot_ids.as_ref().and_then(|ids| ids.first()).cloned().unwrap_or_default() } else { chat.bot_id.clone() };
            state.bot(&bot_id).map_or_else(|| "The bot".to_owned(), |bot| bot.name.clone())
        };
        let codex = id.starts_with("codex-");
        let floor = codex.then(Floor::new);
        let wait = self.handoff.unwrap_or_else(|| ask_wait(if codex { "codex" } else { &provider }));
        let holder = Holder { desk: Arc::downgrade(self), session: id.to_owned(), chat: chat_id.clone(), author, delivery, floor: floor.clone() };
        let call = VoiceCall::new(Arc::new(holder), CallOptions { drives, ..CallOptions::new(name, wait) });
        // Events come from wherever the change was made: the call looks at the chat in a task of its own.
        let changed = Arc::new(Notify::new());
        let listening = ws.events.on({
            let changed = changed.clone();
            move |_, event| {
                let of = match event {
                    Event::Turn { chat, .. } => Some(chat.as_str()),
                    Event::Request { view } => view.text("chatId"),
                    _ => None,
                };
                if of == Some(chat_id.as_str()) {
                    changed.notify_one();
                }
            }
        });
        let looking = Arc::downgrade(&call);
        let changes = tokio::spawn(async move {
            loop {
                changed.notified().await;
                let Some(call) = looking.upgrade() else { return };
                call.changed();
            }
        })
        .abort_handle();
        let follows = Follows { call: call.clone(), floor, listening, changes };
        let unused = {
            let mut inner = self.inner.lock();
            match inner.entry(id) {
                Some(entry) if entry.follows.is_none() => {
                    entry.follows = Some(follows);
                    None
                }
                _ => Some(follows),
            }
        };
        match unused {
            Some(unused) => unused.end(Some(ws)),
            None => call.begin(),
        }
    }

    /// Runs a tool the live voice called. `ask_bot` sends the person's words to the chat as a typed message goes: a
    /// normal turn with the chat's own history, tools and approvals, or into the turn under way. It answers with the
    /// bot's reply cut to a length that suits speech, or with what became of the words when the reply takes longer.
    /// `bot_status` and `stop_bot` are about the work under way.
    pub async fn live_tool(self: &Arc<Self>, session_id: &str, name: &str, args: &Value) -> Result<String> {
        self.session_of(session_id).await?;
        let ws = self.ws()?;
        let (chat_id, author, call, _tool) = {
            let inner = self.inner.lock();
            let entry = &inner.sessions.iter().find(|(known, _)| known == session_id).ok_or_else(|| failure("That live voice session has ended."))?.1;
            let follows = entry.follows.as_ref();
            // Held to the end of this call: nothing else is told while the voice waits for a tool.
            let tool = follows.and_then(|follows| follows.floor.as_ref()).map(|floor| floor.tool());
            (entry.chat_id.clone(), entry.author.clone(), follows.map(|follows| follows.call.clone()), tool)
        };
        if let Some(member) = author.as_ref().and_then(|author| author.text("memberId"))
            && !ws.people(&ws.read()).in_chat(&chat_id, member)
        {
            return Err(failure("This chat is no longer shared with you."));
        }
        let call = call.ok_or_else(|| failure("That live voice session has ended."))?;
        match name {
            "bot_status" => Ok(call.status()),
            "stop_bot" => Ok(call.stop_work().await),
            "ask_bot" => {
                let asked = [args.at("request"), args.at("message")].into_iter().find(|value| !value.is_null()).map_or_else(String::new, js::string);
                let claim = || self.claim(session_id).unwrap_or_default();
                let answer = call.ask(&asked, claim);
                tokio::pin!(answer);
                loop {
                    tokio::select! {
                        answer = &mut answer => return Ok(answer),
                        () = tokio::time::sleep(LOOK) => call.changed(),
                    }
                }
            }
            _ => Err(failure("The voice asked for a tool it doesn't have.")),
        }
    }

    fn claim(&self, session_id: &str) -> Option<String> {
        let mut inner = self.inner.lock();
        let entry = inner.entry(session_id)?;
        Some(entry.speech.get_or_insert_with(|| VoiceTurns::new(session_id)).claim())
    }

    /// Puts words into a session this window started: the window holds its connection.
    fn tell_window(&self, id: &str, text: &str, run_id: Option<&str>) -> bool {
        if !self.is_own(id) {
            return false;
        }
        let mut told = json!({"sessionId": id, "type": "say", "text": text});
        if let Some(run) = run_id {
            told.put("runId", run);
        }
        self.ws.upgrade().is_some_and(|ws| ws.host.window_send("live-voice", told))
    }

    /// Puts words into a ChatGPT voice, outside a tool call, for it to say. False when it can't be told.
    async fn tell_voice(&self, id: &str, text: &str, run_id: Option<&str>) -> bool {
        let spoken = match self.voice.adapter.codex() {
            Some(codex) => codex.say(id, text).await,
            None => false,
        };
        let told = spoken || self.tell_window(id, text, run_id);
        // What the voice says next is that turn's written reply.
        if told
            && let Some(run) = run_id
            && let Some(entry) = self.inner.lock().entry(id)
        {
            entry.speech.get_or_insert_with(|| VoiceTurns::new(id)).tell(run);
        }
        told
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
    }
}

/// What this computer does for the call of one session.
struct Holder {
    desk: Weak<Desk>,
    session: String,
    chat: String,
    author: Option<Map>,
    delivery: Option<String>,
    floor: Option<Arc<Floor>>,
}

impl Holder {
    fn desk_and_ws(&self) -> Option<(Arc<Desk>, Arc<Workspace>)> {
        let desk = self.desk.upgrade()?;
        let ws = desk.ws.upgrade()?;
        Some((desk, ws))
    }

    fn member(&self) -> Option<&str> {
        self.author.as_ref().and_then(|author| author.text("memberId"))
    }
}

/// How many of a chat's newest turns a call looks at.
const RECENT_RUNS: usize = 64;

impl CallHost for Holder {
    /// The chat as this computer knows it now. Not called when the chat is gone, or no longer the caller's.
    fn read(&self, then: &mut dyn FnMut(&View<'_>)) {
        let Some((_, ws)) = self.desk_and_ws() else { return };
        let state = ws.read();
        let Some(chat) = state.chat(&self.chat) else { return };
        if self.member().is_some_and(|member| !ws.people(&state).in_chat(&self.chat, member)) {
            return;
        }
        let member = self.author.as_ref().map(|_| self.member().unwrap_or_default());
        let asks = asks_for_person(&ws.asks.visible(&ws, &state), &self.chat, member);
        // What the apps are shown of the turns that run: a quiet reaction to an emoji is not work the person knows of.
        let shown = |name: &str| ws.registry().shown().iter().find(|shown| shown.name == name).map(|shown| (shown.make)(&ws, &state));
        let turn = ws.active.get(&self.chat);
        let (busy, steerable) = match shown("steerable") {
            Some(turns) => {
                let steerable = turns.at(&self.chat).as_bool();
                (steerable.is_some(), steerable)
            }
            None => (turn.is_some(), turn.as_ref().map(|turn| turn.state().steer.is_some())),
        };
        let turn = turn.filter(|_| busy);
        let runs: Vec<&Run> = state.runs().iter().filter(|run| run.chat_id == self.chat).take(RECENT_RUNS).collect();
        let working = || runs.iter().copied().find(|run| run.status == "Working");
        let run = turn.as_ref().and_then(|turn| state.run(&turn.run_id).or_else(working));
        let intents = shown("intents");
        let queued = bk_core::queued(&state, &self.chat)
            .iter()
            .filter(|item| !item.truthy("taskReviewId"))
            .map(|item| {
                let mut waiting = Waiting::of(item);
                let others = turn.as_ref().is_some_and(|turn| {
                    let mut sender = Map::new();
                    sender.set("author", turn.sender.author.clone().map(Value::Object));
                    sender.set("from", turn.sender.from.clone().map(Value::Object));
                    sender.set("agentOrigin", turn.sender.agent_origin.clone().map(Value::Object));
                    sender_key(item) != sender_key(&Value::Object(sender))
                });
                waiting.steer_failed = !item.truthy("steer") || item.truthy("steerFailed") || others;
                waiting
            })
            .collect();
        then(&View {
            busy,
            run,
            runs,
            messages: &chat.messages,
            from: 0,
            asks,
            queued,
            steerable: steerable.filter(|_| busy),
            intent: intents.as_ref().and_then(|intents| intents.text(&self.chat)),
            todos: chat.extra.at("todos"),
        });
    }

    /// The person's words, sent as a typed message goes: by the busy setting of the device they speak on, else this
    /// computer's.
    fn send(&self, text: String, voice_id: String) -> BoxFuture<Result<Sending>> {
        let sent = self.desk_and_ws().ok_or_else(|| failure("Voice isn't ready yet. Try again in a moment.")).and_then(|(_, ws)| {
            let mut options = Map::new();
            options.put("voiceId", voice_id);
            options.set("author", self.author.clone().map(Value::Object));
            options.put("delivery", self.delivery.as_deref().unwrap_or("default"));
            let delivery = self.delivery.clone().unwrap_or_else(|| {
                let chosen = ws.read().settings().at("chatDisplay").text("busyDelivery").map(str::to_owned);
                chosen.unwrap_or_else(|| "steer".to_owned())
            });
            let sent = ws.engine().submit(&ws, &self.chat, &text, options)?;
            // Words that wait, or join the turn under way, start nothing that ends.
            let done = (!sent.queued).then(|| Box::pin(sent.finished()) as BoxFuture<Result<()>>);
            Ok(Sending { delivery: Some(delivery), done })
        });
        Box::pin(async move { sent })
    }

    fn stop(&self) -> BoxFuture<Result<()>> {
        let Some((_, ws)) = self.desk_and_ws() else { return Box::pin(async { Ok(()) }) };
        if let Some(author) = &self.author {
            let state = ws.read();
            let sender = Sender { author: Some(author.clone()), ..Sender::default() };
            let may = state.chat(&self.chat).is_some_and(|chat| ws.people(&state).grants(chat, &sender).can("chats", "control"));
            if !may {
                return Box::pin(async { Err(failure("Your team role can't stop it.")) });
            }
        }
        ws.engine().stop(&ws, &self.chat, Map::new())
    }

    fn tell(&self, text: String, about: Told) -> BoxFuture<bool> {
        let Some(desk) = self.desk.upgrade() else { return Box::pin(async { false }) };
        match &self.floor {
            Some(floor) => {
                let id = self.session.clone();
                floor.say(move || Box::pin(async move { about.wanted() && desk.tell_voice(&id, &text, about.run_id.as_deref()).await }))
            }
            None => {
                let told = desk.tell_window(&self.session, &text, about.run_id.as_deref());
                Box::pin(async move { told })
            }
        }
    }

    fn mine(&self, message: &Message) -> bool {
        message.extra.at("author").text("memberId") == self.member()
    }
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
