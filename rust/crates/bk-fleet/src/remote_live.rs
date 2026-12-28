//! Live voice in another computer's chat, from this window. It follows `desktop/desktop/remote-live.mjs`.
//!
//! The microphone and speaker are here; the chat, the bot and the provider's keys are on the other
//! computer. Each call is bound, from its first step to its last, to one computer and one session with
//! it, one chat and one voice session id:
//!   - every send goes to that computer only, and stops once the window moved to another one;
//!   - what the voice is told is from that computer's chat only, as that same client last sent it. A reply
//!     is found by the message's voice id and its run, never by position or by "the newest bot text"
//!     ([`bk_voice::call`]);
//!   - a switch, the end of the call or a new call ends it here: its waits, timers and listeners stop,
//!     the window is told to close its microphone and connection, and the other computer is told to end it.
//!
//! Where the audio goes is checked here too ([`crate::live_endpoints`]). Codex sessions run inside the
//! other computer, so they aren't offered here.
//!
//! It needs a tokio runtime: timers and the "end it" calls run on it. Build it inside the runtime.

use std::collections::{HashMap, HashSet};
use std::sync::{Arc, Weak};
use std::time::Duration;

use bk_base::json::{Json, JsonMut, Map, Value};
use bk_base::{Error, Result, js, json};
use bk_core::BoxFuture;
use bk_state::Message;
use bk_voice::call::{CallHost, CallOptions, Sending, Snapshot, Told, VOICE_CALL, VOICE_PLACE, View, VoiceCall, ask_wait, asks_for_person, is_update};
use bk_voice::history::VoiceTurns;
use parking_lot::Mutex;
use tokio::runtime::Handle;
use tokio::sync::Notify;

use crate::live_endpoints::{Offers, check_session, exchange_offer};
use crate::remote_dialogs::Bound;

/// How the voice hands work to the bot there.
pub const ASK_BOT: &str = "ask_bot";
/// What a call says when the window moved to another computer.
pub const SWITCHED: &str = "You switched computers, so the voice call ended.";
/// What a ChatGPT live voice says here.
pub const CODEX_HERE: &str = "ChatGPT live voice works on the computer itself. Choose another live voice in Settings › Voice to talk from here.";
/// What a computer without `live-endpoint-v1` says.
pub fn needs_update(name: &str) -> String {
    format!("Update {name} to talk with its bots from here.")
}
/// What a call says when the other computer no longer shares with AI providers. The computer itself says the same.
pub const AI_OFF_THERE: &str = "AI sharing is off on that computer. Turn it on there in Settings › Device access.";
/// What a start says when the provider changed under it.
pub const NOT_SELECTED: &str = "The live voice that started isn't the one chosen in Settings › Voice, so nothing was sent. Try again.";
/// What a start says when its handle is gone.
pub const PENDING_GONE: &str = "That voice call was ended before it started. Try again.";

/// Stops a listener.
pub type Unsub = Box<dyn FnOnce() + Send>;
/// A listener for changes of the computer in use or its chats.
pub type Listener = Arc<dyn Fn() + Send + Sync>;

/// The computer in use (`remotehosts.mjs` `bind`), as live voice needs it, every method about that
/// computer and that client only.
pub trait LiveBound: Bound {
    /// The computer's name.
    fn name(&self) -> String;
    /// What the computer can do (`live-endpoint-v1` and the like).
    fn capabilities(&self) -> Vec<String>;
    /// Who this window is there, when it is a member's.
    fn member_id(&self) -> Option<String>;
    /// The chat as the client last sent it, or none if it is gone: `{ botId, botName, delivery?, work }`.
    /// `delivery` is how this person's messages go while the bot works, and `work` is what a call reads of
    /// the chat ([`Snapshot::from_value`], with `requests` as they are in place of `asks`).
    fn chat(&self, chat_id: &str) -> Option<Value>;
    /// Keeps that chat flowing in.
    fn follow(&self, chat_id: &str);
    /// Calls `listener` on every change of the client or its chats. The result stops it.
    fn on_change(&self, listener: Listener) -> Unsub;
    /// The live voice that computer will start for the bot.
    fn live_provider(&self, bot_id: &str) -> Option<String>;
    /// The person said on that computer that AI providers get nothing more from it.
    fn ai_off(&self) -> bool;
}

/// Tells the window a call is over: `(sessionId, reason)`.
pub type Ended = Arc<dyn Fn(&str, &str) + Send + Sync>;
/// Gives the window words for the voice to say when nobody speaks: `(sessionId, text, runId)`. False when
/// there is no window.
pub type Say = Arc<dyn Fn(&str, &str, Option<&str>) -> bool + Send + Sync>;

/// What live voice stands on.
pub struct LiveOptions {
    /// The computer in use right now.
    pub bind: Arc<dyn Fn() -> Arc<dyn LiveBound> + Send + Sync>,
    /// Tells the window to close the call's microphone and connection: `(sessionId, reason)`.
    pub ended: Ended,
    /// Gives the window words for the voice to say.
    pub say: Say,
    /// This computer's own way to post a WebRTC offer to the provider.
    pub offers: Arc<dyn Offers>,
    /// How long `ask_bot` waits for a reply before the voice is told the bot is still at work. Without it,
    /// as long as the voice's provider allows.
    pub timeout: Option<Duration>,
    /// How long the end of a turn waits for its reply (800 ms).
    pub settle: Duration,
    /// A new handle.
    pub new_id: Arc<dyn Fn() -> String + Send + Sync>,
}

impl LiveOptions {
    /// The defaults of the JS: the provider's own waits, 800 ms, random ids, nobody told.
    pub fn new(bind: Arc<dyn Fn() -> Arc<dyn LiveBound> + Send + Sync>, offers: Arc<dyn Offers>) -> Self {
        Self {
            bind,
            ended: Arc::new(|_, _| {}),
            say: Arc::new(|_, _, _| false),
            offers,
            timeout: None,
            settle: Duration::from_millis(800),
            new_id: Arc::new(bk_base::uuid),
        }
    }
}

/// The window's `beginLiveVoice` options.
#[derive(Clone, Debug, Default)]
pub struct BeginOptions {
    /// `openai`, `azure`, `gemini` or `elevenlabs`.
    pub provider: Option<String>,
    /// For Azure, the resource's origin.
    pub azure_origin: Option<String>,
}

/// The window's `startLiveVoice` options.
#[derive(Clone, Debug, Default)]
pub struct StartOptions {
    /// A look before the microphone opens: nothing is started.
    pub prepare: bool,
    /// The handle from `begin`.
    pub handle: Option<String>,
    /// For WebRTC, the offer.
    pub sdp: Option<String>,
    /// The person is driving ("voice-place-v1").
    pub drives: bool,
}

/// The window's `liveVoiceTranscript` options.
#[derive(Clone, Debug)]
pub struct TranscriptOptions {
    /// `user` or `assistant`.
    pub role: String,
    /// The provider's id for the item, if it has one.
    pub item: Option<String>,
    /// A final text that replaces what was said so far (an assistant's).
    pub replace: bool,
    /// The item has just begun.
    pub started: bool,
    /// The turn whose written reply the voice is now reading.
    pub run_id: Option<String>,
}

impl Default for TranscriptOptions {
    fn default() -> Self {
        Self { role: "user".into(), item: None, replace: false, started: false, run_id: None }
    }
}

struct Lane {
    number: u64,
    partial: HashMap<String, String>,
    finished: HashSet<String>,
}

struct CallState {
    id: Option<String>,
    turns: Option<VoiceTurns>,
    /// What follows the bot's work there, once the session is set up.
    work: Option<Arc<VoiceCall>>,
    lanes: HashMap<String, Lane>,
    done: bool,
    cleanups: Vec<Box<dyn FnOnce() + Send>>,
}

/// One call, from start to end.
struct Call {
    bound: Arc<dyn LiveBound>,
    chat_id: String,
    state: Mutex<CallState>,
}

impl Call {
    fn live(&self) -> bool {
        !self.state.lock().done && self.bound.still()
    }
}

/// What a start asks the computer for, and how its call is followed.
struct Asked<'a> {
    chat_id: &'a str,
    bot_id: &'a str,
    name: &'a str,
    provider: &'a str,
    azure_origin: Option<&'a str>,
    sdp: Option<&'a str>,
    drives: bool,
}

struct Pending {
    bound: Arc<dyn LiveBound>,
    chat_id: String,
    bot_id: String,
    provider: String,
    azure_origin: Option<String>,
    stop_watch: Option<Unsub>,
}

#[derive(Default)]
struct Book {
    calls: HashMap<String, Arc<Call>>,
    pending: HashMap<String, Pending>,
    /// Calls whose handle was claimed by a start that waits for the computer's session. Kept by handle, so an end
    /// or a new begin in that time finds and cancels them (the JS leaves such a call out of every list).
    starting: HashMap<String, Arc<Call>>,
}

struct Inner {
    options: LiveOptions,
    runtime: Handle,
    book: Mutex<Book>,
}

/// Live voice in another computer's chat. Cheap to clone.
#[derive(Clone)]
pub struct RemoteLive {
    inner: Arc<Inner>,
}

fn text_of(value: Option<&Value>) -> String {
    value.map_or_else(String::new, js::string)
}

impl Inner {
    fn drop_pending(&self, handle: &str) {
        let entry = self.book.lock().pending.remove(handle);
        if let Some(stop) = entry.and_then(|entry| entry.stop_watch) {
            stop();
        }
    }

    /// A call that is not yet watching anything.
    fn new_call(bound: Arc<dyn LiveBound>, chat_id: &str) -> Arc<Call> {
        Arc::new(Call {
            bound,
            chat_id: chat_id.to_owned(),
            state: Mutex::new(CallState { id: None, turns: None, work: None, lanes: HashMap::new(), done: false, cleanups: Vec::new() }),
        })
    }

    /// A switch away from the call's computer ends the call, whatever it is doing. So does the person's "Don't allow"
    /// there: the microphone here goes straight to the provider, and that computer can't close it.
    fn watch(self: &Arc<Self>, call: &Arc<Call>) {
        let (inner, watched) = (self.clone(), call.clone());
        let stop = call.bound.on_change(Arc::new(move || {
            if !watched.bound.still() {
                inner.close(&watched, Some(SWITCHED));
            } else if watched.bound.ai_off() {
                inner.close(&watched, Some(AI_OFF_THERE));
            }
        }));
        Self::until_end(call, stop);
    }

    /// Runs `cleanup` when the call ends, or now when it already has.
    fn until_end(call: &Arc<Call>, cleanup: Box<dyn FnOnce() + Send>) {
        let mut state = call.state.lock();
        if state.done {
            // Ended while this was being put on: nothing is left to stop it later.
            drop(state);
            cleanup();
        } else {
            state.cleanups.push(cleanup);
        }
    }

    /// Follows the bot's work there for one call ([`bk_voice::call`]), from what the bound client is sent.
    fn follow_work(&self, call: &Arc<Call>, name: &str, provider: &str, drives: bool) {
        let wait = self.options.timeout.unwrap_or_else(|| ask_wait(provider));
        let holder = Holder { bound: call.bound.clone(), chat_id: call.chat_id.clone(), call: Arc::downgrade(call), say: self.options.say.clone() };
        let work = VoiceCall::new(Arc::new(holder), CallOptions { settle: self.options.settle, drives, ..CallOptions::new(name, wait) });
        // Changes come from wherever the client hears them, many at a time while a reply streams: the call looks
        // once for all of them, in a task of its own.
        let changed = Arc::new(Notify::new());
        let stop = call.bound.on_change(Arc::new({
            let changed = changed.clone();
            move || changed.notify_one()
        }));
        let watching = Arc::downgrade(&work);
        let (bound, chat_id) = (call.bound.clone(), call.chat_id.clone());
        let looking = self.runtime.spawn(async move {
            loop {
                changed.notified().await;
                let Some(work) = watching.upgrade() else { return };
                // The window may look at other chats meanwhile, which replaces what that computer sends.
                bound.follow(&chat_id);
                work.changed();
            }
        });
        call.state.lock().work = Some(work.clone());
        let ended = work.clone();
        Self::until_end(
            call,
            Box::new(move || {
                stop();
                looking.abort();
                ended.end();
            }),
        );
        work.begin();
    }

    /// Cancels every call that is starting.
    fn close_starting(&self, reason: Option<&str>) {
        let starting: Vec<Arc<Call>> = self.book.lock().starting.values().cloned().collect();
        for call in &starting {
            self.close(call, reason);
        }
    }

    fn close(&self, call: &Arc<Call>, reason: Option<&str>) {
        let (id, cleanups) = {
            let mut state = call.state.lock();
            if state.done {
                return;
            }
            state.done = true;
            (state.id.clone(), std::mem::take(&mut state.cleanups))
        };
        {
            let mut book = self.book.lock();
            if let Some(id) = &id {
                book.calls.remove(id);
            }
            book.starting.retain(|_, held| !Arc::ptr_eq(held, call));
        }
        for cleanup in cleanups {
            cleanup();
        }
        if let Some(id) = &id {
            if call.bound.still() {
                self.end_remote(call.bound.clone(), id.clone());
            }
            if let Some(reason) = reason {
                (self.options.ended)(id, reason);
            }
        }
    }

    /// Tells the other computer to end the session, without waiting and without minding the answer.
    fn end_remote(&self, bound: Arc<dyn LiveBound>, id: String) {
        self.runtime.spawn(async move {
            let _ = bound.call("link.voice.endLive", vec![Value::String(id)]).await;
        });
    }

    fn of_session(&self, id: &str) -> Result<Arc<Call>> {
        let call = self.book.lock().calls.get(id).cloned();
        match call {
            Some(call) if call.live() => Ok(call),
            Some(_) => Err(Error::new(SWITCHED)),
            None => Err(Error::new("This voice call has ended.")),
        }
    }
}

/// A start in progress. If its future is dropped, or it fails, the call is cancelled: nothing keeps its listener or its place.
struct Starting {
    inner: Arc<Inner>,
    call: Arc<Call>,
    armed: bool,
}

impl Drop for Starting {
    fn drop(&mut self) {
        if self.armed {
            self.inner.close(&self.call, None);
        }
    }
}

/// What one call does on the other computer.
struct Holder {
    bound: Arc<dyn LiveBound>,
    chat_id: String,
    call: Weak<Call>,
    say: Say,
}

impl Holder {
    /// The call, while it goes on.
    fn live(&self) -> Option<Arc<Call>> {
        self.call.upgrade().filter(|call| call.live())
    }
}

impl CallHost for Holder {
    fn read(&self, then: &mut dyn FnMut(&View<'_>)) {
        if self.live().is_none() {
            return;
        }
        let Some(chat) = self.bound.chat(&self.chat_id) else { return };
        let work = chat.at("work");
        if !work.is_object() {
            return;
        }
        let mut snapshot = Snapshot::from_value(work);
        snapshot.asks = asks_for_person(work.list("requests"), &self.chat_id, self.bound.member_id().as_deref());
        then(&snapshot.view());
    }

    fn send(&self, text: String, voice_id: String) -> BoxFuture<Result<Sending>> {
        let (bound, chat_id) = (self.bound.clone(), self.chat_id.clone());
        Box::pin(async move {
            let delivery = bound.chat(&chat_id).and_then(|chat| chat.text("delivery").map(str::to_owned));
            let mut options = json!({"voiceId": voice_id});
            if let Some(delivery) = &delivery {
                options.put("delivery", delivery.as_str());
            }
            bound.call("send", vec![json!(chat_id), json!(text), options]).await?;
            Ok(Sending { delivery, done: None })
        })
    }

    fn stop(&self) -> BoxFuture<Result<()>> {
        let (bound, chat_id) = (self.bound.clone(), self.chat_id.clone());
        Box::pin(async move {
            bound.call("stop", vec![json!(chat_id)]).await?;
            Ok(())
        })
    }

    fn tell(&self, text: String, about: Told) -> BoxFuture<bool> {
        let id = self.live().and_then(|call| call.state.lock().id.clone());
        let told = id.is_some_and(|id| (self.say)(&id, &text, about.run_id.as_deref()));
        Box::pin(async move { told })
    }

    fn mine(&self, message: &Message) -> bool {
        message.extra.at("author").text("memberId") == self.bound.member_id().as_deref()
    }
}

/// `a ?? b` over two optional values.
fn first<'a>(one: Option<&'a Value>, two: Option<&'a Value>) -> Option<&'a Value> {
    one.filter(|value| !value.is_null()).or(two)
}

impl RemoteLive {
    /// Live voice over `options`. Build it inside the tokio runtime.
    pub fn new(options: LiveOptions) -> Self {
        Self { inner: Arc::new(Inner { options, runtime: Handle::current(), book: Mutex::new(Book::default()) }) }
    }

    /// Ends every call of this window, open or about to be, and says why.
    pub fn end_all(&self, reason: &str) {
        let (waiting, calls): (Vec<String>, Vec<Arc<Call>>) = {
            let book = self.inner.book.lock();
            (book.pending.keys().cloned().collect(), book.calls.values().cloned().collect())
        };
        for handle in waiting {
            self.inner.drop_pending(&handle);
        }
        self.inner.close_starting(Some(reason));
        for call in calls {
            self.inner.close(&call, Some(reason));
        }
    }

    /// The window's `beginLiveVoice(chatId, { provider, azureOrigin })`, before it opens the microphone:
    /// binds the call to the computer and client shown now, that chat and the chosen provider, and gives
    /// back an opaque handle for its start.
    pub fn begin(&self, chat_id: &str, options: &BeginOptions) -> Result<String> {
        self.begin_on((self.inner.options.bind)(), chat_id, options)
    }

    /// [`begin`](Self::begin) on a computer of the unified view, whose bot the call is with. `chat_id` is
    /// that computer's own id.
    pub fn begin_on(&self, bound: Arc<dyn LiveBound>, chat_id: &str, options: &BeginOptions) -> Result<String> {
        let inner = &self.inner;
        if !bound.capabilities().iter().any(|name| name == "live-endpoint-v1") {
            return Err(Error::new(needs_update(&bound.name())));
        }
        let provider = options.provider.as_deref();
        if provider == Some("codex") {
            return Err(Error::new(CODEX_HERE));
        }
        let Some(provider) = provider.filter(|name| ["openai", "azure", "gemini", "elevenlabs"].contains(name)) else {
            return Err(Error::new("Choose a live voice in Settings › Voice."));
        };
        let Some(now) = bound.chat(chat_id) else { return Err(Error::new("That chat is gone.")) };
        let bot_id = match now.get("botId") {
            Some(Value::String(id)) if !id.is_empty() => id.clone(),
            Some(id) if json::truthy(id) => js::string(id),
            _ => return Err(Error::new("That chat's bot is gone.")),
        };
        // What that computer will start must be what the window chose (a bot's own live voice over the shared one).
        if bound.live_provider(&bot_id).as_deref() != Some(provider) {
            return Err(Error::new(NOT_SELECTED));
        }
        // One call at a time from this window: a new one ends the ones before, started or not.
        let others: Vec<Arc<Call>> = inner.book.lock().calls.values().cloned().collect();
        for other in &others {
            inner.close(other, Some("A new voice call started."));
        }
        // A call still waiting for its session from the computer is one of them: it is cancelled, and the session it gets is closed.
        inner.close_starting(Some("A new voice call started."));
        let handles: Vec<String> = inner.book.lock().pending.keys().cloned().collect();
        for handle in handles {
            inner.drop_pending(&handle);
        }
        let handle = (inner.options.new_id)();
        let azure_origin = (provider == "azure").then(|| options.azure_origin.clone().unwrap_or_default());
        let (watching, key) = (inner.clone(), handle.clone());
        let watched = bound.clone();
        let stop = bound.on_change(Arc::new(move || {
            if !watched.still() {
                watching.drop_pending(&key);
            }
        }));
        inner.book.lock().pending.insert(
            handle.clone(),
            Pending { bound, chat_id: chat_id.to_owned(), bot_id, provider: provider.to_owned(), azure_origin, stop_watch: Some(stop) },
        );
        Ok(handle)
    }

    /// The window's `startLiveVoice(chatId, options)`: `options.handle` from `begin`, and for WebRTC the
    /// offer. A `prepare` call starts nothing (the answer is `None`, JS's `undefined`).
    pub async fn start(&self, chat_id: &str, options: &StartOptions) -> Result<Option<Value>> {
        let inner = &self.inner;
        if options.prepare {
            return Ok(None);
        }
        // The handle is claimed in one step with the call that holds it: a second start of it finds nothing, and an
        // end or a new begin finds the call while it waits for the computer.
        let handle = options.handle.clone().unwrap_or_default();
        let claimed = {
            let mut book = inner.book.lock();
            book.pending.remove(&handle).map(|mut entry| {
                let call = Inner::new_call(entry.bound.clone(), &entry.chat_id);
                book.starting.insert(handle.clone(), call.clone());
                (call, entry.stop_watch.take(), entry)
            })
        };
        let Some((call, stop_watch, entry)) = claimed else { return Err(Error::new(PENDING_GONE)) };
        if let Some(stop) = stop_watch {
            stop();
        }
        let mut guard = Starting { inner: inner.clone(), call: call.clone(), armed: true };
        let (bound, entry_chat, bot_id, provider, azure_origin) = (entry.bound, entry.chat_id, entry.bot_id, entry.provider, entry.azure_origin);
        if !bound.still() {
            return Err(Error::new(SWITCHED));
        }
        if entry_chat != chat_id {
            return Err(Error::new(PENDING_GONE));
        }
        let now = bound.chat(chat_id);
        let same_bot = now.as_ref().and_then(|now| now.get("botId")).and_then(Value::as_str) == Some(bot_id.as_str());
        if !same_bot || bound.live_provider(&bot_id).as_deref() != Some(provider.as_str()) {
            return Err(Error::new(NOT_SELECTED));
        }
        let name = now.as_ref().and_then(|now| now.text("botName")).unwrap_or("The bot").to_owned();
        inner.watch(&call);
        let asked = Asked {
            chat_id,
            bot_id: &bot_id,
            name: &name,
            provider: &provider,
            azure_origin: azure_origin.as_deref(),
            sdp: options.sdp.as_deref(),
            drives: options.drives,
        };
        let started = self.begin_session(&call, &bound, asked).await;
        match started {
            Ok(answer) => {
                guard.armed = false;
                Ok(Some(answer))
            }
            Err(error) => {
                inner.close(&call, None);
                Err(error)
            }
        }
    }

    async fn begin_session(&self, call: &Arc<Call>, bound: &Arc<dyn LiveBound>, asked: Asked<'_>) -> Result<Value> {
        let Asked { chat_id, bot_id, name, provider, azure_origin, sdp, drives } = asked;
        let inner = &self.inner;
        bound.follow(chat_id);
        // The offer never goes to the other computer: it asks for a socket session (a short-lived secret), and this
        // computer makes the call with the provider itself.
        let mut wanted = json!({ "chatId": chat_id, "botId": bot_id });
        // A computer that knows a call beside the bot's work gives the voice its tools for that work.
        if bound.capabilities().iter().any(|known| known == VOICE_CALL) {
            wanted.put("call", true);
        }
        // An older computer isn't told of the car, and what it tells its voice may name the chat on screen. What this
        // window tells the voice is worded for a car either way.
        if drives && bound.capabilities().iter().any(|known| known == VOICE_PLACE) {
            wanted.put("place", "car");
        }
        let session = bound.call("link.voice.live", vec![wanted]).await?;
        let session_id = session.get("id").filter(|id| json::truthy(id));
        // A call that ended while the computer was answering (an end, a new begin, a switch) never registers the
        // session, and the session is closed where it was made.
        let late = |id: Option<&Value>| {
            if let Some(id) = id
                && bound.still()
            {
                inner.end_remote(bound.clone(), js::string(id));
            }
            Err(Error::new(SWITCHED))
        };
        if !call.live() {
            return late(session_id);
        }
        let Some(session_id) = session_id else { return Err(Error::new("Live voice didn't start. Try again.")) };
        let id = js::string(session_id);
        let turns = VoiceTurns::new(&id);
        {
            // The check and the registration are one step against `close`, which takes the same lock first.
            let mut state = call.state.lock();
            if state.done {
                drop(state);
                return late(Some(session_id));
            }
            state.id = Some(id.clone());
            state.turns = Some(turns);
            let mut book = inner.book.lock();
            book.calls.insert(id, call.clone());
            book.starting.retain(|_, held| !Arc::ptr_eq(held, call));
        }
        let webrtc = sdp.is_some_and(|sdp| !sdp.is_empty());
        // The session is with the provider the window chose, checked against that choice and not against the reply
        // itself; for Azure, at the chosen resource too. Then its addresses must be that provider's own.
        if session.get("provider").and_then(Value::as_str) != Some(provider) {
            return Err(Error::new(NOT_SELECTED));
        }
        check_session(&session, webrtc, azure_origin)?;
        let Some(sdp) = sdp.filter(|_| webrtc) else {
            inner.follow_work(call, name, provider, drives);
            return Ok(session);
        };
        let answered = exchange_offer(&session, sdp, &*inner.options.offers, azure_origin).await?;
        if !call.live() {
            return Err(Error::new(SWITCHED));
        }
        inner.follow_work(call, name, provider, drives);
        Ok(answered)
    }

    /// The window's `liveVoiceTranscript`: a line of the person's or the voice's, written into that chat
    /// there. What the other computer answered is given back; a line that is not kept answers `null`
    /// (JS's `undefined`).
    pub async fn transcript(&self, session_id: &str, text: Option<&str>, is_final: Option<bool>, options: &TranscriptOptions) -> Result<Value> {
        let call = self.inner.of_session(session_id)?;
        let (Some(text), Some(is_final)) = (text, is_final) else { return Ok(Value::Null) };
        let role = options.role.as_str();
        // Words the app gave the voice to say are nobody's in the chat, if a provider writes them down as the person's.
        if (role != "user" && role != "assistant") || (role == "user" && is_update(text)) {
            return Ok(Value::Null);
        }
        let sent = {
            let mut state = call.state.lock();
            let state = &mut *state;
            let lane = state.lanes.entry(role.to_owned()).or_insert_with(|| Lane { number: 1, partial: HashMap::new(), finished: HashSet::new() });
            let item = options.item.as_deref().filter(|item| !item.is_empty() && js::len(item) <= 128);
            let named = item.is_some();
            let key = item.map_or_else(|| lane.number.to_string(), |item| format!("item-{item}"));
            let turns = state.turns.as_mut().ok_or_else(|| Error::new("This voice call has ended."))?;
            if role == "assistant"
                && let Some(run) = options.run_id.as_deref().filter(|run| !run.is_empty())
            {
                turns.tell(run);
            }
            if lane.finished.contains(&key) && !(role == "assistant" && is_final && options.replace) {
                return Ok(Value::Null);
            }
            if options.started {
                if role == "user" {
                    turns.start(&key);
                } else {
                    turns.output(&key);
                }
                if text.is_empty() {
                    return Ok(Value::Null);
                }
            }
            let previous = lane.partial.get(&key).cloned().unwrap_or_default();
            let words = if is_final {
                if text.is_empty() { previous } else { text.to_owned() }
            } else if options.replace {
                text.to_owned()
            } else {
                previous + text
            };
            let words = js::head(&words, 32000).to_owned();
            if js::trim(&words).is_empty() {
                return Ok(Value::Null);
            }
            if is_final {
                lane.partial.remove(&key);
                if named {
                    lane.finished.insert(key.clone());
                } else {
                    lane.number += 1;
                }
            } else {
                lane.partial.insert(key.clone(), words.clone());
            }
            let id = state.id.clone().unwrap_or_default();
            if role == "user" {
                let line = turns.input(&key);
                vec![json!(call.chat_id), json!(line), json!(words), json!(is_final)]
            } else {
                let output = turns.output(&key);
                if is_final {
                    turns.finish_output(&key);
                }
                let mut extra = Map::new();
                extra.insert("role".into(), json!("assistant"));
                extra.insert("sessionId".into(), json!(id));
                if let Some(after) = output.after_voice_id.filter(|after| !after.is_empty()) {
                    extra.insert("afterVoiceId".into(), Value::String(after));
                }
                if let Some(run) = output.run_id.filter(|run| !run.is_empty()) {
                    extra.insert("runId".into(), Value::String(run));
                }
                vec![json!(call.chat_id), json!(format!("{id}:assistant-{key}")), json!(words), json!(is_final), Value::Object(extra)]
            }
        };
        call.bound.call("recordVoiceLine", sent).await
    }

    /// The window's `liveVoiceTool`: `ask_bot` sends the person's words to that chat there; `bot_status`
    /// and `stop_bot` are about the work under way.
    pub async fn tool(&self, session_id: &str, name: &str, args: &Value) -> Result<String> {
        let call = self.inner.of_session(session_id)?;
        let work = call.state.lock().work.clone().ok_or_else(|| Error::new("This voice call has ended."))?;
        let answer = match name {
            "bot_status" => work.status(),
            "stop_bot" => work.stop_work().await,
            ASK_BOT => {
                let asked = text_of(first(args.get("request"), args.get("message")));
                let claim = || call.state.lock().turns.as_mut().map(VoiceTurns::claim).unwrap_or_default();
                work.ask(&asked, claim).await
            }
            _ => return Err(Error::new("The voice asked for a tool it doesn't have.")),
        };
        Ok(if call.live() { answer } else { SWITCHED.to_owned() })
    }

    /// The window's `endLiveVoice`. An empty id ends every call this window started.
    pub async fn end(&self, session_id: &str) {
        let inner = &self.inner;
        // A call not started yet is ended by its handle, or with every call ("").
        if !session_id.is_empty() && inner.book.lock().pending.contains_key(session_id) {
            return inner.drop_pending(session_id);
        }
        // A start that waits for its session is ended by its handle too: it is cancelled and the session it gets is closed.
        if !session_id.is_empty() {
            let starting = inner.book.lock().starting.get(session_id).cloned();
            if let Some(call) = starting {
                return inner.close(&call, None);
            }
        }
        if session_id.is_empty() {
            let handles: Vec<String> = inner.book.lock().pending.keys().cloned().collect();
            for handle in handles {
                inner.drop_pending(&handle);
            }
            inner.close_starting(None);
        }
        let calls: Vec<Arc<Call>> = {
            let book = inner.book.lock();
            if session_id.is_empty() { book.calls.values().cloned().collect() } else { book.calls.get(session_id).cloned().into_iter().collect() }
        };
        for call in &calls {
            inner.close(call, None);
        }
    }

    /// Whether the session is a call of this window.
    pub fn has(&self, session_id: &str) -> bool {
        self.inner.book.lock().calls.contains_key(session_id)
    }

    /// Whether a session or a handle is of a call here, open or about to be.
    pub fn knows(&self, id: &str) -> bool {
        let book = self.inner.book.lock();
        book.calls.contains_key(id) || book.pending.contains_key(id) || book.starting.contains_key(id)
    }

    /// How many calls are open.
    pub fn open(&self) -> usize {
        self.inner.book.lock().calls.len()
    }

    /// How many calls are begun and not yet started.
    pub fn waiting(&self) -> usize {
        self.inner.book.lock().pending.len()
    }
}
