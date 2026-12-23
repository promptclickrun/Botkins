//! Live voice in another computer's chat, from this window. It follows `desktop/desktop/remote-live.mjs`.
//!
//! The microphone and speaker are here; the chat, the bot and the provider's keys are on the other
//! computer. Each call is bound, from its first step to its last, to one computer and one session with
//! it, one chat and one voice session id:
//!   - every send goes to that computer only, and stops once the window moved to another one;
//!   - what `ask_bot` reads is that computer's chat only, as that same client last sent it, and only the
//!     reply to that request, found by the message's voice id and its run, never by position or by "the
//!     newest bot text". With no correlated reply there is no answer, and the voice says so;
//!   - a switch, the end of the call or a new call ends it here: its waits, timers and listeners stop,
//!     the window is told to close its microphone and connection, and the other computer is told to end it.
//!
//! Where the audio goes is checked here too ([`crate::live_endpoints`]). Codex sessions run inside the
//! other computer, so they aren't offered here.
//!
//! It needs a tokio runtime: timers and the "end it" calls run on it. Build it inside the runtime.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use bk_base::json::{Map, Value};
use bk_base::{Error, Result, js, json};
use parking_lot::Mutex;
use tokio::runtime::Handle;
use tokio::sync::oneshot;
use tokio::task::JoinHandle;

use crate::live_endpoints::{Offers, check_session, exchange_offer};
use crate::remote_dialogs::Bound;

/// The one tool the voice has.
pub const ASK_BOT: &str = "ask_bot";
const MAX_REPLY: usize = 4000;
const CUT_NOTE: &str = " (The reply was cut here. The rest is in the chat.)";
const STILL_WORKING: &str = "The bot is still working on it. Tell the person the answer will be in the chat.";
const LOOK: &str = "The bot needs the person to answer something first. Ask them to look at the chat and answer there, then ask again.";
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
    /// The chat as the client last sent it: `{ botId, messages, asking, running }`, or none if it is gone.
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

/// The turns of one live session (`link/voice-history.mjs` `VoiceTurns`; `bk_voice::history::VoiceTurns`
/// is the one to hand in).
pub trait Turns: Send {
    /// A fresh voice id for a request the voice makes.
    fn claim(&mut self) -> String;
    /// The person began a line.
    fn start(&mut self, item: &str);
    /// The id of the person's line `item`.
    fn input(&mut self, item: &str) -> String;
    /// The voice's answer `item`: the id of the person's line it follows, if any.
    fn output(&mut self, item: &str) -> Option<String>;
    /// The voice's answer `item` is complete.
    fn finish_output(&mut self, item: &str);
}

/// Tells the window a call is over: `(sessionId, reason)`.
pub type Ended = Arc<dyn Fn(&str, &str) + Send + Sync>;
/// Makes the turns of a session from its id.
pub type MakeTurns = Arc<dyn Fn(&str) -> Box<dyn Turns> + Send + Sync>;

/// What live voice stands on.
pub struct LiveOptions {
    /// The computer in use right now.
    pub bind: Arc<dyn Fn() -> Arc<dyn LiveBound> + Send + Sync>,
    /// Tells the window to close the call's microphone and connection: `(sessionId, reason)`.
    pub ended: Ended,
    /// This computer's own way to post a WebRTC offer to the provider.
    pub offers: Arc<dyn Offers>,
    /// How long `ask_bot` waits for a reply (10 minutes).
    pub timeout: Duration,
    /// How long a reply must stay the same before it is said (800 ms).
    pub settle: Duration,
    /// A new handle.
    pub new_id: Arc<dyn Fn() -> String + Send + Sync>,
    /// A new set of turns for a session id.
    pub turns: MakeTurns,
}

impl LiveOptions {
    /// The defaults of the JS: 10 minutes, 800 ms, random ids, nobody told.
    pub fn new(bind: Arc<dyn Fn() -> Arc<dyn LiveBound> + Send + Sync>, offers: Arc<dyn Offers>, turns: MakeTurns) -> Self {
        Self {
            bind,
            ended: Arc::new(|_, _| {}),
            offers,
            timeout: Duration::from_secs(10 * 60),
            settle: Duration::from_millis(800),
            new_id: Arc::new(bk_base::uuid),
            turns,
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
}

impl Default for TranscriptOptions {
    fn default() -> Self {
        Self { role: "user".into(), item: None, replace: false, started: false }
    }
}

struct Lane {
    number: u64,
    partial: HashMap<String, String>,
    finished: HashSet<String>,
}

struct CallState {
    id: Option<String>,
    turns: Option<Box<dyn Turns>>,
    lanes: HashMap<String, Lane>,
    done: bool,
    cleanups: Vec<(u64, Box<dyn FnOnce() + Send>)>,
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
    ticket: u64,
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

    fn next_ticket(&self) -> u64 {
        let mut book = self.book.lock();
        book.ticket += 1;
        book.ticket
    }

    /// A call that is not yet watching anything.
    fn new_call(bound: Arc<dyn LiveBound>, chat_id: &str) -> Arc<Call> {
        Arc::new(Call {
            bound,
            chat_id: chat_id.to_owned(),
            state: Mutex::new(CallState { id: None, turns: None, lanes: HashMap::new(), done: false, cleanups: Vec::new() }),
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
        let ticket = self.next_ticket();
        let mut state = call.state.lock();
        if state.done {
            // Ended while the listener was being put on: nothing is left to stop it later.
            drop(state);
            stop();
        } else {
            state.cleanups.push((ticket, stop));
        }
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
        for (_, cleanup) in cleanups {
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

/// One request waiting for its reply.
struct Reply {
    answered: bool,
    settle: Option<JoinHandle<()>>,
    limit: Option<JoinHandle<()>>,
    off_change: Option<Unsub>,
    tx: Option<oneshot::Sender<String>>,
    cancel: u64,
}

/// The one way out: every wait, timer and listener of this request stops, and it answers once.
fn finish(call: &Arc<Call>, reply: &Arc<Mutex<Reply>>, text: &str) {
    let (off, limit, settle, tx, cancel) = {
        let mut held = reply.lock();
        if held.answered {
            return;
        }
        held.answered = true;
        (held.off_change.take(), held.limit.take(), held.settle.take(), held.tx.take(), held.cancel)
    };
    if let Some(off) = off {
        off();
    }
    if let Some(limit) = limit {
        limit.abort();
    }
    if let Some(settle) = settle {
        settle.abort();
    }
    call.state.lock().cleanups.retain(|(ticket, _)| *ticket != cancel);
    if let Some(tx) = tx {
        let _ = tx.send(text.to_owned());
    }
}

/// `m.field` of a message that is an object.
fn field<'a>(message: &'a Value, key: &str) -> Option<&'a Value> {
    message.get(key)
}

fn is_text(message: &Value, key: &str, wanted: &str) -> bool {
    field(message, key).and_then(Value::as_str) == Some(wanted)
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

    /// The written reply to the request with `voice_id`: the bot's messages of the run that request
    /// started (or was steered into), once that run is over. Found by ids in the chat that bound client
    /// follows; position and page length play no part.
    async fn reply_to(&self, call: &Arc<Call>, voice_id: String) -> String {
        let (tx, rx) = oneshot::channel();
        let cancel = self.inner.next_ticket();
        let reply = Arc::new(Mutex::new(Reply { answered: false, settle: None, limit: None, off_change: None, tx: Some(tx), cancel }));
        let settle_for = self.inner.options.settle;
        let runtime = self.inner.runtime.clone();
        let look: Listener = {
            let (call, reply) = (call.clone(), reply.clone());
            Arc::new(move || {
                if !call.live() {
                    return finish(&call, &reply, SWITCHED);
                }
                let Some(now) = call.bound.chat(&call.chat_id) else { return };
                let none = Vec::new();
                let messages = now.get("messages").and_then(Value::as_array).unwrap_or(&none);
                let heard = messages.iter().find(|m| is_text(m, "voiceId", &voice_id) && is_text(m, "role", "user"));
                let Some(run_id) = heard.and_then(|heard| first(heard.get("runId"), heard.get("steeredRunId"))).filter(|id| json::truthy(id)) else { return };
                if now.get("asking").is_some_and(json::truthy) {
                    return finish(&call, &reply, LOOK);
                }
                if now.get("running").and_then(Value::as_array).is_some_and(|running| running.contains(run_id)) {
                    return;
                }
                let said: Vec<String> = messages
                    .iter()
                    .filter(|m| is_text(m, "role", "assistant") && !field(m, "interim").is_some_and(json::truthy) && field(m, "runId") == Some(run_id))
                    .map(|m| field(m, "text").filter(|text| !text.is_null()).map(js::string).unwrap_or_default())
                    .filter(|text| !js::trim(text).is_empty())
                    .map(|text| js::trim(&text).to_owned())
                    .collect();
                if said.is_empty() {
                    return;
                }
                let mut held = reply.lock();
                if let Some(old) = held.settle.take() {
                    old.abort();
                }
                let (call, reply) = (call.clone(), reply.clone());
                held.settle = Some(runtime.spawn(async move {
                    tokio::time::sleep(settle_for).await;
                    if !call.live() {
                        return finish(&call, &reply, SWITCHED);
                    }
                    let text = said.join("\n\n");
                    let text =
                        if js::len(&text) <= MAX_REPLY { text } else { format!("{}{CUT_NOTE}", js::trim_end(js::head(&text, MAX_REPLY - js::len(CUT_NOTE)))) };
                    finish(&call, &reply, &text);
                }));
            })
        };
        let off = call.bound.on_change(look.clone());
        let limit = {
            let (call, reply, timeout) = (call.clone(), reply.clone(), self.inner.options.timeout);
            self.inner.runtime.spawn(async move {
                tokio::time::sleep(timeout).await;
                finish(&call, &reply, STILL_WORKING);
            })
        };
        {
            let mut held = reply.lock();
            held.off_change = Some(off);
            held.limit = Some(limit);
        }
        // The call ended (a switch, End, a new call): this request answers with why.
        let cancelled = {
            let (call, reply) = (call.clone(), reply.clone());
            Box::new(move || finish(&call, &reply, SWITCHED)) as Box<dyn FnOnce() + Send>
        };
        call.state.lock().cleanups.push((cancel, cancelled));
        look();
        rx.await.unwrap_or_else(|_| SWITCHED.to_owned())
    }

    /// The window's `beginLiveVoice(chatId, { provider, azureOrigin })`, before it opens the microphone:
    /// binds the call to the computer and client shown now, that chat and the chosen provider, and gives
    /// back an opaque handle for its start.
    pub fn begin(&self, chat_id: &str, options: &BeginOptions) -> Result<String> {
        let inner = &self.inner;
        let bound = (inner.options.bind)();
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
        inner.watch(&call);
        let started = self.begin_session(&call, &bound, chat_id, &bot_id, &provider, azure_origin.as_deref(), options.sdp.as_deref()).await;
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

    #[allow(clippy::too_many_arguments)]
    async fn begin_session(
        &self,
        call: &Arc<Call>,
        bound: &Arc<dyn LiveBound>,
        chat_id: &str,
        bot_id: &str,
        provider: &str,
        azure_origin: Option<&str>,
        sdp: Option<&str>,
    ) -> Result<Value> {
        let inner = &self.inner;
        bound.follow(chat_id);
        // The offer never goes to the other computer: it asks for a socket session (a short-lived secret), and this
        // computer makes the call with the provider itself.
        let session = bound.call("link.voice.live", vec![json!({ "chatId": chat_id, "botId": bot_id })]).await?;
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
        let turns = (inner.options.turns)(&id);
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
            return Ok(session);
        };
        let answered = exchange_offer(&session, sdp, &*inner.options.offers, azure_origin).await?;
        if !call.live() {
            return Err(Error::new(SWITCHED));
        }
        Ok(answered)
    }

    /// The window's `liveVoiceTranscript`: a line of the person's or the voice's, written into that chat
    /// there. What the other computer answered is given back; a line that is not kept answers `null`
    /// (JS's `undefined`).
    pub async fn transcript(&self, session_id: &str, text: Option<&str>, is_final: Option<bool>, options: &TranscriptOptions) -> Result<Value> {
        let call = self.inner.of_session(session_id)?;
        let (Some(text), Some(is_final)) = (text, is_final) else { return Ok(Value::Null) };
        let role = options.role.as_str();
        if role != "user" && role != "assistant" {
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
                let after = turns.output(&key);
                if is_final {
                    turns.finish_output(&key);
                }
                let mut extra = Map::new();
                extra.insert("role".into(), json!("assistant"));
                extra.insert("sessionId".into(), json!(id));
                if let Some(after) = after.filter(|after| !after.is_empty()) {
                    extra.insert("afterVoiceId".into(), Value::String(after));
                }
                vec![json!(call.chat_id), json!(format!("{id}:assistant-{key}")), json!(words), json!(is_final), Value::Object(extra)]
            }
        };
        call.bound.call("recordVoiceLine", sent).await
    }

    /// The window's `liveVoiceTool`: `ask_bot` sends the request to that chat there and waits for the reply to it.
    pub async fn tool(&self, session_id: &str, name: &str, args: &Value) -> Result<String> {
        let call = self.inner.of_session(session_id)?;
        if name != ASK_BOT {
            return Err(Error::new("The voice asked for a tool it doesn't have."));
        }
        let asked = first(args.get("request"), args.get("message"));
        let request = js::head(js::trim(&text_of(asked)), 32000).to_owned();
        if request.is_empty() {
            return Ok("The request was empty.".into());
        }
        let voice_id = call.state.lock().turns.as_mut().map(|turns| turns.claim()).unwrap_or_default();
        let sent = call.bound.call("send", vec![json!(call.chat_id), json!(request), json!({ "voiceId": voice_id, "delivery": "steer" })]).await;
        if let Err(error) = sent {
            return Ok(if call.live() {
                let said = if error.message().is_empty() { "the computer didn't answer." } else { error.message() };
                format!("The message didn't reach the bot: {said}")
            } else {
                SWITCHED.to_owned()
            });
        }
        Ok(self.reply_to(&call, voice_id).await)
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

    /// How many calls are open.
    pub fn open(&self) -> usize {
        self.inner.book.lock().calls.len()
    }

    /// How many calls are begun and not yet started.
    pub fn waiting(&self) -> usize {
        self.inner.book.lock().pending.len()
    }
}
