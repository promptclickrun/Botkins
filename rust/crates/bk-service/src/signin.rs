//! Sign-in sessions from a terminal or a phone, and the sign-in of a tool on the web. Follows
//! `desktop/desktop/terminal/signin.mjs` (the session engine, `startTool`, `answerTool`,
//! `cancelTool`, `toolFlow` and `tool`).
//!
//! A sign-in is a session with a numbered list of events the command line reads as they come:
//!
//! ```text
//! { type: "code", url, code }     open the page, type the code
//! { type: "open", url }           open the page on any device ("back" and "host" too, for a tool on the web)
//! { type: "output", text }        a line the tool printed
//! { type: "prompt", text }        the tool waits for a line (with `secret` the command line does not show it)
//! ```
//!
//! **Nothing of a session is written to the log**: a page's address and a code are for the person
//! who asked, and are gone when the session ends. This module has no log at all, and what a sign-in
//! server says in a refusal is shown only after [`shown_text`] has written what would move or hide text
//! as its number.
//!
//! A tool on the web (a remote MCP server) signs in through a browser too, and the browser is sent
//! back to an address on this computer. With the browser on another device that page cannot load,
//! so the person copies its address and pastes it here ([`SignIns::start_tool`]). The pasted
//! address is judged by the sign-in itself ([`ToolSignIn::answer`]).
//!
//! The providers' own flows (Copilot's code, `codex login`, the pasted tokens) are `bk_plans::signin`'s;
//! this engine is the same one, standalone, and [`SignIns::follow`] and [`run_tool`] let a flow
//! of any kind use it.

use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::{Arc, LazyLock},
    time::Duration,
};

use bk_base::{Error, Map, Result, Value, js, json, time::now_ms};
use parking_lot::Mutex;
use regex::Regex;
use tokio::{
    io::AsyncReadExt,
    sync::{oneshot, watch},
};

use crate::{BoxFuture, shown::shown_text};

const MAX_EVENTS: usize = 400;
/// A session is ended after this long, whatever it is doing.
pub const SESSION_MS: u64 = 15 * 60_000;
/// A sign-in nobody reads any more (its command line was closed) is ended after this long.
pub const ABANDONED_MS: u64 = 45_000;
/// A phone is given longer: the person is on the provider's page, and the app may be in the background.
pub const PHONE_PATIENCE_MS: u64 = 10 * 60_000;
/// How long a tool's sign-in waits for its address: the person signs in on another device and carries the address back.
pub const TOOL_ANSWER_MS: u64 = 10 * 60_000;
/// How long an ended session can still be read.
pub const KEEP_MS: u64 = 60_000;
/// How long the second step waits for the sign-in server after it has the address.
pub const ANSWER_WAIT_MS: u64 = 30_000;
/// The words of `ENDED_FOR_PORT` of `desktop/oauth.mjs`.
pub const ENDED_FOR_PORT: &str = "This sign-in was ended: a sign-in to another tool needed its port. Start it again.";
/// The codes a refusal of the sign-in itself has: not "this address is turned away, and the sign-in is open".
const REFUSALS: [&str; 2] = ["ANSWERED", "NO_SIGN_IN"];

/// A sign-in server's own words can be in a refusal: what would move or hide text on a terminal is
/// written as its number, and the rest is cut to 600 characters.
pub fn plain(text: &str) -> String {
    js::head(&shown_text(text), 600).to_owned()
}

/// The host of an address, as text that is safe to show.
fn host_of(address: &str) -> String {
    match url::Url::parse(address) {
        Ok(url) => match url.host_str() {
            Some(host) => plain(&match url.port() {
                Some(port) => format!("{host}:{port}"),
                None => host.to_owned(),
            }),
            None => String::new(),
        },
        Err(_) => String::new(),
    }
}

/// Ends a running piece of work.
pub type Cancel = Arc<dyn Fn() -> BoxFuture<'static, ()> + Send + Sync>;
/// Takes one line the person typed.
pub type Input = Arc<dyn Fn(String) + Send + Sync>;
/// Takes the address a browser was sent back to.
type Take = Arc<dyn Fn(&Value) -> Result<()> + Send + Sync>;

struct Inner {
    events: Vec<Value>,
    next: u64,
    done: bool,
    error: Option<String>,
    result: Option<Value>,
    ended: i64,
    waiting: usize,
    answering: usize,
    input: Option<Input>,
    take: Option<Take>,
    cancel: Option<Cancel>,
    cancelled: bool,
    read: i64,
    limit: Option<usize>,
    expires: i64,
}

/// What is called when a sign-in is done.
pub type Done = Arc<dyn Fn(&Value) + Send + Sync>;

/// One sign-in or install, as the work that runs it sees it.
pub struct Session {
    pub id: String,
    key: Mutex<Option<String>>,
    kind: &'static str,
    held: bool,
    inner: Mutex<Inner>,
    /// Counts what changed, so a reader that waits wakes for the next event or the end.
    bump: watch::Sender<u64>,
    over: watch::Sender<bool>,
}

impl Session {
    fn new(key: &str, kind: &'static str, held: bool) -> Arc<Self> {
        Arc::new(Self {
            id: bk_base::uuid(),
            key: Mutex::new(Some(key.to_owned())),
            kind,
            held,
            inner: Mutex::new(Inner {
                events: Vec::new(),
                next: 0,
                done: false,
                error: None,
                result: None,
                ended: 0,
                waiting: 0,
                answering: 0,
                input: None,
                take: None,
                cancel: None,
                cancelled: false,
                read: now_ms(),
                limit: None,
                expires: 0,
            }),
            bump: watch::channel(0).0,
            over: watch::channel(false).0,
        })
    }

    /// Adds an event, `{ n, ...event }`, to the list readers follow. The list keeps the last 400.
    pub fn emit(&self, event: Value) {
        {
            let mut inner = self.inner.lock();
            inner.next += 1;
            let mut numbered = Map::new();
            numbered.insert("n".into(), json!(inner.next));
            if let Value::Object(fields) = event {
                numbered.extend(fields);
            }
            inner.events.push(Value::Object(numbered));
            if inner.events.len() > MAX_EVENTS {
                inner.events.remove(0);
            }
        }
        self.bump.send_modify(|count| *count += 1);
    }

    /// What a typed line is given to (nothing: the session isn't waiting for one).
    pub fn set_input(&self, input: Option<Input>) {
        self.inner.lock().input = input;
    }

    /// How the session is ended.
    ///
    /// A session that was ended before its work said how (the work starts a moment after the session
    /// does) is ended the moment it does: the end is not lost.
    pub fn set_cancel(&self, cancel: Option<Cancel>) {
        let ended = {
            let mut inner = self.inner.lock();
            inner.cancel = cancel.clone();
            inner.cancelled
        };
        if let (true, Some(cancel)) = (ended, cancel) {
            tokio::spawn(async move { cancel().await });
        }
    }

    /// The person ended it.
    pub fn cancelled(&self) -> bool {
        self.inner.lock().cancelled
    }

    /// Which kind of work this is: `sign-in` or `install`.
    pub fn kind(&self) -> &'static str {
        self.kind
    }

    fn key(&self) -> Option<String> {
        self.key.lock().clone()
    }

    /// The session no longer holds its key: another may be started (Copilot's cancel does this).
    pub fn release_key(&self) {
        *self.key.lock() = None;
    }

    fn done(&self) -> bool {
        self.inner.lock().done
    }

    /// Somebody reads this session right now: a read waits for an event, or one came in the last 3 seconds.
    fn following(&self) -> bool {
        let inner = self.inner.lock();
        inner.waiting > 0 || now_ms() - inner.read < 3000
    }
}

/// What a run of a session came to.
pub type Run = Box<dyn FnOnce(Arc<Session>) -> BoxFuture<'static, Result<Value>> + Send>;
/// Turns what the run answered into the session's result, or says why it failed.
pub type Finish = Box<dyn FnOnce(Value) -> BoxFuture<'static, Result<Value>> + Send>;

/// How a session is started: [`SignIns::follow`].
pub struct Follow {
    /// Names what is signed in: one open session at a time for each.
    pub key: String,
    pub what: &'static str,
    /// What is said when one is open already.
    pub busy: String,
    pub run: Run,
    pub finish: Finish,
    pub abandoned_ms: u64,
    /// Started to be answered later: nobody follows it, and nobody takes it over.
    pub held: bool,
}

/// The times of the engine, for a test to shorten.
#[derive(Clone, Copy, Debug)]
pub struct Times {
    pub session: Duration,
    pub keep: Duration,
    pub answer_wait: Duration,
    /// How long a cancel waits for the work to end.
    pub cancel_wait: Duration,
    /// The longest a check for a left session waits.
    pub watch: Duration,
}

impl Default for Times {
    fn default() -> Self {
        Self {
            session: Duration::from_millis(SESSION_MS),
            keep: Duration::from_millis(KEEP_MS),
            answer_wait: Duration::from_millis(ANSWER_WAIT_MS),
            cancel_wait: Duration::from_secs(5),
            watch: Duration::from_secs(5),
        }
    }
}

/// The sign-in sessions of a host.
pub struct SignIns {
    sessions: Mutex<HashMap<String, Arc<Session>>>,
    times: Times,
}

fn refusal(message: &str, code: &str) -> Error {
    Error::coded(code, message)
}

impl SignIns {
    pub fn new(times: Times) -> Arc<Self> {
        Arc::new(Self { sessions: Mutex::new(HashMap::new()), times })
    }

    /// The session with this key that is not over, or nothing.
    pub fn open(&self, key: &str) -> Option<Arc<Session>> {
        self.sessions.lock().values().find(|session| !session.done() && session.key().as_deref() == Some(key)).cloned()
    }

    /// The latest session with this key that is over and still kept.
    pub fn last(&self, key: &str) -> Option<Arc<Session>> {
        let sessions = self.sessions.lock();
        sessions
            .values()
            .filter(|session| session.key().as_deref() == Some(key))
            .filter(|session| session.done())
            .max_by_key(|session| session.inner.lock().ended)
            .cloned()
    }

    /// One session: `run` does the work and says what happens through [`Session::emit`]; `finish`
    /// gives the result. Answers the session's id.
    pub async fn follow(self: &Arc<Self>, options: Follow) -> Result<String> {
        let Follow { key, what, busy, run, finish, abandoned_ms, held } = options;
        let others: Vec<Arc<Session>> = self.sessions.lock().values().cloned().collect();
        for other in others {
            if other.key().as_deref() != Some(key.as_str()) || other.done() {
                continue;
            }
            // One that was started to be answered later is nobody's to take over: only its end, or `--cancel`, frees it.
            // One nobody follows any more is ended; one somebody is still following is theirs.
            if other.held || other.following() {
                return Err(Error::new(busy));
            }
            self.cancel(&other.id).await;
            // Its own end is waited for: what it held, a port or a place in a list, is free then. Not for ever.
            let mut over = other.over.subscribe();
            let _ = tokio::time::timeout(self.times.cancel_wait, over.wait_for(|over| *over)).await;
            if !other.done() {
                return Err(Error::new(busy));
            }
        }
        // The waits above let another caller in: only one open session has a key.
        if self.open(&key).is_some() {
            return Err(Error::new(busy));
        }
        let session = Session::new(&key, what, held);
        self.sessions.lock().insert(session.id.clone(), session.clone());
        let this = self.clone();
        let abandoned = Duration::from_millis(abandoned_ms);
        // A session nobody reads any more is ended.
        let watching = {
            let (this, session) = (this.clone(), session.clone());
            let every = (abandoned / 4).clamp(Duration::from_millis(10), self.times.watch);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(every).await;
                    let left = {
                        let inner = session.inner.lock();
                        inner.waiting == 0 && (now_ms() - inner.read) as u128 > abandoned.as_millis()
                    };
                    if left {
                        this.cancel(&session.id).await;
                        return;
                    }
                }
            })
        };
        let limit = {
            let (this, session, wait) = (this.clone(), session.clone(), self.times.session);
            tokio::spawn(async move {
                tokio::time::sleep(wait).await;
                this.cancel(&session.id).await;
            })
        };
        let keep = self.times.keep;
        let worker = session.clone();
        tokio::spawn(async move {
            let outcome = match run(worker.clone()).await {
                Ok(value) => finish(value).await,
                Err(error) => Err(error),
            };
            limit.abort();
            watching.abort();
            {
                let mut inner = worker.inner.lock();
                match outcome {
                    Ok(result) => inner.result = Some(result),
                    Err(error) => inner.error = Some(error.message().to_owned()),
                }
                inner.done = true;
                inner.ended = now_ms();
            }
            worker.over.send_replace(true);
            worker.bump.send_modify(|count| *count += 1);
            let (sessions, id) = (this.clone(), worker.id.clone());
            tokio::spawn(async move {
                tokio::time::sleep(keep).await;
                sessions.sessions.lock().remove(&id);
            });
        });
        Ok(session.id.clone())
    }

    /// The events after `after`: at once when there are some or the sign-in is over, else when one comes or `ms` have passed.
    pub async fn read(&self, id: &str, after: u64, ms: u64) -> Result<Value> {
        let session = self.sessions.lock().get(id).cloned().ok_or_else(|| Error::new("That sign-in is over."))?;
        let view = |session: &Session| {
            let inner = session.inner.lock();
            let mut out = Map::new();
            out.insert(
                "events".into(),
                Value::Array(inner.events.iter().filter(|event| event.get("n").and_then(Value::as_u64).is_some_and(|n| n > after)).cloned().collect()),
            );
            out.insert("next".into(), json!(inner.next));
            out.insert("done".into(), json!(inner.done));
            if inner.done {
                if let Some(error) = &inner.error {
                    out.insert("error".into(), json!(error));
                }
                if let Some(result) = &inner.result {
                    out.insert("result".into(), result.clone());
                }
            }
            out.insert("wantsInput".into(), json!(inner.input.is_some() && !inner.done));
            Value::Object(out)
        };
        session.inner.lock().read = now_ms();
        let ready = view(&session);
        let has = |value: &Value| {
            value.get("events").and_then(Value::as_array).is_some_and(|events| !events.is_empty()) || value.get("done").and_then(Value::as_bool) == Some(true)
        };
        if has(&ready) {
            return Ok(ready);
        }
        let mut bump = session.bump.subscribe();
        session.inner.lock().waiting += 1;
        // The count can have moved between the look above and the wait: look again once subscribed.
        let waited = if has(&view(&session)) { Ok(()) } else { tokio::time::timeout(Duration::from_millis(ms), bump.changed()).await.map(|_| ()) };
        {
            let mut inner = session.inner.lock();
            inner.waiting -= 1;
            inner.read = now_ms();
        }
        let _ = waited;
        Ok(view(&session))
    }

    /// A line the person typed, for a sign-in that asked for one.
    pub fn input(&self, id: &str, text: &Value) -> Result<()> {
        let session = self.sessions.lock().get(id).cloned();
        let Some(session) = session.filter(|session| !session.done()) else { return Err(Error::new("That sign-in is over.")) };
        let (input, limit) = {
            let inner = session.inner.lock();
            (inner.input.clone(), inner.limit)
        };
        let Some(input) = input else { return Err(Error::new("This sign-in isn't waiting for anything to be typed.")) };
        match text.as_str() {
            Some(line) if js::len(line) <= limit.unwrap_or(4000) => {
                input(js::trim(line).to_owned());
                Ok(())
            }
            _ => Err(Error::new(format!("That is too long to be {}.", if limit.is_some() { "the address" } else { "a code" }))),
        }
    }

    /// Ends a session. Says whether there was one to end.
    pub async fn cancel(&self, id: &str) -> bool {
        let session = self.sessions.lock().get(id).cloned();
        let Some(session) = session.filter(|session| !session.done()) else { return false };
        let cancel = {
            let mut inner = session.inner.lock();
            inner.cancelled = true;
            inner.cancel.clone()
        };
        if let Some(cancel) = cancel {
            cancel().await;
        }
        true
    }

    /// Ends every sign-in (the service is stopping).
    pub async fn close(&self) {
        let ids: Vec<String> = self.sessions.lock().keys().cloned().collect();
        for id in ids {
            self.cancel(&id).await;
        }
    }

    // ── A tool on the web ───────────────────────────────────────────────────────────────────────

    /// Signs a tool in through a browser on another device. The session says the page to open
    /// (`{ type: "open", url, back }`) and then asks for the address the browser was sent back to,
    /// which starts with `back`. `hold` is for a second step with no terminal (`--start`): nobody
    /// follows it, it is not taken over, another `--start` for the same tool gets the same sign-in
    /// again (`already`), and the plain form, which follows, is refused (`HELD`).
    ///
    /// Answers `{ session, minutes, already? }`: `minutes` is how long the sign-in waits for the address.
    pub async fn start_tool(self: &Arc<Self>, tool: &Tool, how: Arc<dyn ToolSignIn>, options: ToolOptions) -> Result<Value> {
        let key = format!("tool:{}", tool.id);
        let again = || {
            let open = self.open(&key).filter(|open| open.held)?;
            // What is left of the wait, not the whole wait.
            let minutes = ((open.inner.lock().expires - now_ms()) as f64 / 60_000.0).ceil().max(1.0) as u64;
            Some(json!({"session": open.id, "minutes": minutes, "already": true}))
        };
        if options.hold
            && let Some(first) = again()
        {
            return Ok(first);
        }
        if self.open(&key).is_some_and(|open| open.held) {
            return Err(refusal(
                &format!("A sign-in for {} is open and waits for its address. Give it the address with `--finish`, or end it with `--cancel`.", tool.name),
                "HELD",
            ));
        }
        let (id, name, done, answer_ms) = (tool.id.clone(), tool.name.clone(), options.done.clone(), options.answer_ms);
        let this = self.clone();
        let started = self
            .follow(Follow {
                key: key.clone(),
                what: "sign-in",
                busy: format!("A sign-in to {} is already in progress, and somebody follows it. Finish it there, or end it with `--cancel` (botkins tools sign-in, botkins plugins sign-in).", tool.name),
                abandoned_ms: if options.hold { TOOL_ANSWER_MS } else { options.abandoned_ms },
                held: options.hold,
                run: Box::new(move |session| Box::pin(async move { this.tool_flow(&session, how, answer_ms).await })),
                finish: Box::new(move |outcome| {
                    Box::pin(async move {
                        // The account is the sign-in server's word: shown as text, and cut.
                        let account = outcome.get("account").and_then(Value::as_str).filter(|account| !account.is_empty()).map(|account| js::head(&plain(account), 120).to_owned());
                        let mut result = Map::new();
                        result.insert("id".into(), json!(id));
                        result.insert("name".into(), json!(name));
                        result.insert("signedIn".into(), json!(true));
                        result.insert("again".into(), json!(outcome.get("again").and_then(Value::as_bool) == Some(true)));
                        result.insert("host".into(), outcome.get("host").cloned().unwrap_or(Value::Null));
                        if let Some(account) = account {
                            result.insert("account".into(), json!(account));
                        }
                        let result = Value::Object(result);
                        if let Some(done) = done {
                            done(&result);
                        }
                        Ok(result)
                    })
                }),
            })
            .await;
        match started {
            Ok(session) => Ok(json!({"session": session, "minutes": ((options.answer_ms as f64 / 60_000.0).round()).max(1.0) as u64})),
            // Two `--start` at once: the one that lost gets the sign-in of the one that won.
            Err(error) => options.hold.then(again).flatten().ok_or(error),
        }
    }

    async fn tool_flow(self: &Arc<Self>, session: &Arc<Session>, how: Arc<dyn ToolSignIn>, answer_ms: u64) -> Result<Value> {
        {
            let mut inner = session.inner.lock();
            inner.expires = now_ms() + answer_ms as i64;
            // An address can be long (the code in it may be a signed text), so a line may be longer than a typed code.
            inner.limit = Some(8000);
        }
        let cancel_how = how.clone();
        session.set_cancel(Some(Arc::new(move || {
            let how = cancel_how.clone();
            Box::pin(async move { how.cancel() })
        })));
        // An address that is turned away says why, with a code that tells the command line the sign-in is still open.
        // (The reason never holds the address: it is made by the sign-in from what it itself named.)
        let answer_how = how.clone();
        session.inner.lock().take = Some(Arc::new(move |address: &Value| {
            let Some(text) = address.as_str().filter(|text| js::len(text) <= 8000) else {
                return Err(refusal("That is too long to be the address.", "BAD_ADDRESS"));
            };
            answer_how
                .answer(text)
                .map_err(|error| refusal(&plain(error.message()), error.code().filter(|code| REFUSALS.contains(code)).unwrap_or("BAD_ADDRESS")))
        }));
        let over = Arc::new(Mutex::new(false));
        let waker: Arc<Mutex<Option<oneshot::Sender<Option<String>>>>> = Arc::new(Mutex::new(None));
        let host: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let outcome: Arc<Mutex<Option<ToolOutcome>>> = Arc::new(Mutex::new(None));
        let paste = {
            let (session, over, waker) = (session.clone(), over.clone(), waker.clone());
            Arc::new(move |back: String| {
                let (session, over, waker) = (session.clone(), over.clone(), waker.clone());
                tokio::spawn(async move {
                    let mut text = format!(
                        "When you have signed in, the browser goes to an address that starts with {back}. On another device than this computer that page does not load, which is expected. Copy the whole address from the browser's address bar and paste it here. Paste only the address that your own browser was sent to, from a page that you opened from this output."
                    );
                    while !*over.lock() {
                        // `secret`: the command line asks for it without showing it. The address holds a code.
                        session.emit(json!({"type": "prompt", "text": text, "secret": true}));
                        let (send, receive) = oneshot::channel();
                        *waker.lock() = Some(send);
                        let slot = waker.clone();
                        session.set_input(Some(Arc::new(move |value| {
                            if let Some(send) = slot.lock().take() {
                                let _ = send.send(Some(value));
                            }
                        })));
                        let line = receive.await.ok().flatten();
                        session.set_input(None);
                        if *over.lock() {
                            return;
                        }
                        let Some(line) = line else { return };
                        let take = session.inner.lock().take.clone();
                        let Some(take) = take else { return };
                        match take(&Value::String(line)) {
                            Ok(()) => return,
                            // The sign-in has its answer, or is gone: there is nothing more to ask for.
                            Err(error) if error.code() != Some("BAD_ADDRESS") => return,
                            // The refusal says why, and never says the address again.
                            Err(error) => text = format!("{} Paste the whole address again.", error.message()),
                        }
                    }
                });
            })
        };
        let open: Arc<dyn Fn(String, OpenOptions) -> BoxFuture<'static, ()> + Send + Sync> = {
            let (session, host, paste) = (session.clone(), host.clone(), paste.clone());
            Arc::new(move |url, options| {
                let (session, host, paste) = (session.clone(), host.clone(), paste.clone());
                Box::pin(async move {
                    // The page's host, from the address the service made: it is the one thing in the page that the person can check.
                    let shown = host_of(&url);
                    *host.lock() = Some(shown.clone());
                    // A sign-in with a code (Microsoft Entra) takes no address: the person types the code on the page, and that is all.
                    if let Some(code) = options.code {
                        session.emit(json!({"type": "code", "url": url, "code": code, "host": shown}));
                        return;
                    }
                    session.emit(json!({"type": "open", "url": url, "back": options.redirect, "host": shown}));
                    paste(options.redirect.unwrap_or_default());
                })
            })
        };
        let finished: Arc<dyn Fn(ToolOutcome) + Send + Sync> = {
            let outcome = outcome.clone();
            Arc::new(move |value| *outcome.lock() = Some(value))
        };
        let followed: Arc<dyn Fn() -> bool + Send + Sync> = {
            let (session, this) = (session.clone(), self.clone());
            Arc::new(move || {
                let _ = &this;
                session.inner.lock().answering > 0 || (!session.held && session.following())
            })
        };
        let result = how.sign_in(SignInOptions { open, finished, patience: Duration::from_millis(answer_ms), followed }).await;
        *over.lock() = true;
        session.set_input(None);
        session.inner.lock().take = None;
        if let Some(send) = waker.lock().take() {
            let _ = send.send(None);
        }
        result.map_err(|error| Error::new(plain(error.message())))?;
        let mut out = Map::new();
        if let Some(found) = outcome.lock().clone() {
            if found.again {
                out.insert("again".into(), json!(true));
            }
            if let Some(account) = found.account {
                out.insert("account".into(), json!(account));
            }
        }
        out.insert("host".into(), host.lock().clone().map_or(Value::Null, Value::String));
        Ok(Value::Object(out))
    }

    /// The open sign-in of a tool, or nothing.
    pub fn tool_session(&self, tool_id: &str) -> Option<Arc<Session>> {
        self.open(&format!("tool:{tool_id}"))
    }

    /// Gives a tool's open sign-in the address the browser was sent back to, and waits for its end
    /// (the second step of a sign-in started with no terminal). An address that is turned away
    /// fails with the code `BAD_ADDRESS`, and the sign-in stays open for the right one. A sign-in
    /// that has its answer already fails with `ANSWERED`, and with none open `NO_SIGN_IN`. It does
    /// not wait for ever: the sign-in's last step is one request to the sign-in server.
    pub async fn answer_tool(&self, tool_id: &str, address: &Value) -> Result<Value> {
        let session = self.tool_session(tool_id);
        let take = session.as_ref().and_then(|session| session.inner.lock().take.clone());
        let (Some(session), Some(take)) = (session, take) else {
            // A sign-in that another one ended for its port says so, for as long as it is kept: that is the one the person means.
            if self.last(&format!("tool:{tool_id}")).is_some_and(|last| last.inner.lock().error.as_deref() == Some(ENDED_FOR_PORT)) {
                return Err(refusal(ENDED_FOR_PORT, "NO_SIGN_IN"));
            }
            return Err(refusal("No sign-in of this tool waits for an address. Start one first (`--start`).", "NO_SIGN_IN"));
        };
        session.inner.lock().read = now_ms();
        take(address)?;
        // While this waits for the end, somebody is giving the address: the sign-in is not ended for another one's port.
        session.inner.lock().answering += 1;
        let mut over = session.over.subscribe();
        let waited = tokio::time::timeout(self.times.answer_wait, over.wait_for(|over| *over)).await;
        session.inner.lock().answering -= 1;
        if waited.is_err() {
            return Err(Error::new("The sign-in server is slow to answer. Look again in a moment, or end the sign-in with `--cancel`."));
        }
        let inner = session.inner.lock();
        if let Some(error) = &inner.error {
            return Err(Error::new(error.clone()));
        }
        Ok(inner.result.clone().unwrap_or(Value::Null))
    }

    /// Ends a tool's open sign-in, and waits until it is over. Says what is true: `{ cancelled: true }`
    /// when it was ended, `{ cancelled: false, finished: true }` when it was done already (before the
    /// cancel, or while the cancel waited: the tokens are written and stay), `{ cancelled: false }` when none was open.
    pub async fn cancel_tool(&self, tool_id: &str) -> Value {
        let key = format!("tool:{tool_id}");
        let finished = |session: &Session| {
            let inner = session.inner.lock();
            inner.result.is_some() && inner.error.is_none()
        };
        let session = self.tool_session(tool_id);
        let ended = match &session {
            Some(session) => self.cancel(&session.id).await,
            None => false,
        };
        let (true, Some(session)) = (ended, session) else {
            return match self.last(&key) {
                Some(last) if finished(&last) => json!({"cancelled": false, "finished": true}),
                _ => json!({"cancelled": false}),
            };
        };
        let mut over = session.over.subscribe();
        let _ = tokio::time::timeout(self.times.cancel_wait, over.wait_for(|over| *over)).await;
        if session.done() && finished(&session) { json!({"cancelled": false, "finished": true}) } else { json!({"cancelled": true}) }
    }
}

/// A tool that signs in: its id and name.
#[derive(Clone, Debug)]
pub struct Tool {
    pub id: String,
    pub name: String,
}

/// What `start_tool` is told besides the tool.
#[derive(Clone)]
pub struct ToolOptions {
    /// How long the sign-in waits for its address.
    pub answer_ms: u64,
    /// After how long a sign-in that nobody reads is ended (the followed form).
    pub abandoned_ms: u64,
    pub hold: bool,
    /// Called once, when the sign-in is done (the tokens are written). Not for one that was cancelled, refused or timed out.
    pub done: Option<Done>,
}

impl Default for ToolOptions {
    fn default() -> Self {
        Self { answer_ms: TOOL_ANSWER_MS, abandoned_ms: ABANDONED_MS, hold: false, done: None }
    }
}

/// How a page is opened.
#[derive(Clone, Debug, Default)]
pub struct OpenOptions {
    /// Where the browser ends up: the address the pasted one must start with.
    pub redirect: Option<String>,
    /// A sign-in with a code (Microsoft Entra) takes no address.
    pub code: Option<String>,
}

/// What a tool's sign-in said at its end.
#[derive(Clone, Debug, Default)]
pub struct ToolOutcome {
    pub again: bool,
    pub account: Option<String>,
}

/// What a tool's own sign-in is given.
pub struct SignInOptions {
    pub open: Arc<dyn Fn(String, OpenOptions) -> BoxFuture<'static, ()> + Send + Sync>,
    pub finished: Arc<dyn Fn(ToolOutcome) + Send + Sync>,
    pub patience: Duration,
    /// Is somebody following this sign-in right now?
    pub followed: Arc<dyn Fn() -> bool + Send + Sync>,
}

/// The tool's own sign-in (Integrations or Plugins, over `desktop/oauth.mjs`).
pub trait ToolSignIn: Send + Sync {
    /// Runs the sign-in to its end.
    fn sign_in(&self, options: SignInOptions) -> BoxFuture<'_, Result<()>>;
    /// The address the browser was sent back to. Fails with a code: `BAD_ADDRESS` (or none) for one that is turned away, `ANSWERED`, `NO_SIGN_IN`.
    fn answer(&self, address: &str) -> Result<()>;
    fn cancel(&self);
}

// ── A command-line tool's own sign-in ────────────────────────────────────────────────────────────

fn strip_vt(text: &str) -> String {
    static VT: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]").expect("a fixed pattern"));
    VT.replace_all(text, "").into_owned()
}

/// Bytes become text a whole character at a time: what is cut in the middle waits for the next chunk.
#[derive(Default)]
struct Utf8Stream(Vec<u8>);

impl Utf8Stream {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let keep = match std::str::from_utf8(&self.0) {
            Ok(_) => 0,
            Err(error) if error.error_len().is_none() => self.0.len() - error.valid_up_to(),
            Err(_) => 0,
        };
        let cut = self.0.len() - keep;
        let text = String::from_utf8_lossy(&self.0[..cut]).into_owned();
        self.0.drain(..cut);
        text
    }
}

/// How a tool's run is started: its file, its words, and the whole environment it gets (the caller
/// has made it: no colors, no pager, nothing that would look for a browser on this computer).
pub struct ToolRun<'a> {
    pub file: &'a Path,
    pub args: &'a [String],
    pub env: &'a [(String, String)],
    /// What a failed run starts with.
    pub failure: &'a str,
}

/// Runs a tool's own sign-in. What it prints goes to the person, line by line; a web address in a
/// line is also said on its own, so the command line can show it as the page to open. What the
/// person types goes to the tool's input. A question usually ends without a new line
/// ("Paste code here > "): it is said once it stands still for 0.4 s.
pub async fn run_tool(session: &Arc<Session>, tool: ToolRun<'_>) -> Result<()> {
    let cancelled_words = if session.kind() == "install" { "Install cancelled." } else { "Sign-in cancelled." };
    if session.cancelled() {
        return Err(Error::new(cancelled_words));
    }
    let mut command = tokio::process::Command::new(tool.file);
    command.args(tool.args).env_clear().envs(tool.env.iter().cloned()).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    bk_base::os::complete_environment(command.as_std_mut());
    let mut child = command.spawn().map_err(|error| Error::new(error.to_string()))?;
    let mut stdin = child.stdin.take();
    let (lines_in, mut lines_out) = tokio::sync::mpsc::unbounded_channel::<String>();
    // What the person types goes to the tool.
    {
        let (send, mut receive) = tokio::sync::mpsc::unbounded_channel::<String>();
        session.set_input(Some(Arc::new(move |line| {
            let _ = send.send(line);
        })));
        tokio::spawn(async move {
            use tokio::io::AsyncWriteExt;
            while let Some(line) = receive.recv().await {
                let Some(pipe) = stdin.as_mut() else { return };
                // A tool that closed its input is not an error here.
                if pipe.write_all(format!("{line}\n").as_bytes()).await.is_err() {
                    return;
                }
            }
        });
    }
    let (kill_send, mut kill_receive) = tokio::sync::mpsc::unbounded_channel::<()>();
    session.set_cancel(Some(Arc::new(move || {
        let _ = kill_send.send(());
        Box::pin(async {})
    })));
    for pipe in [
        child.stdout.take().map(|pipe| Box::pin(pipe) as std::pin::Pin<Box<dyn tokio::io::AsyncRead + Send>>),
        child.stderr.take().map(|pipe| Box::pin(pipe) as _),
    ]
    .into_iter()
    .flatten()
    {
        let sender = lines_in.clone();
        tokio::spawn(async move {
            let (mut pipe, mut text, mut buffer) = (pipe, Utf8Stream::default(), vec![0u8; 8192]);
            while let Ok(read) = pipe.read(&mut buffer).await {
                if read == 0 {
                    break;
                }
                if sender.send(text.push(&buffer[..read])).is_err() {
                    break;
                }
            }
        });
    }
    drop(lines_in);
    static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"https://[^\s"'<>)\]]+"#).expect("a fixed pattern"));
    static ASKS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[:>?]\s*$").expect("a fixed pattern"));
    static ADDRESS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"https://\S+").expect("a fixed pattern"));
    let mut seen: Vec<String> = Vec::new();
    let (mut rest, mut last) = (String::new(), String::new());
    let mut say = |line: &str, last: &mut String| {
        let text = js::trim_end(line);
        if js::trim(text).is_empty() {
            return;
        }
        *last = js::trim(text).to_owned();
        session.emit(json!({"type": "output", "text": js::head(text, 2000)}));
        for found in URL.find_iter(text) {
            if !seen.iter().any(|url| url == found.as_str()) {
                seen.push(found.as_str().to_owned());
                session.emit(json!({"type": "open", "url": found.as_str()}));
            }
        }
    };
    let mut idle = tokio::time::interval(Duration::from_millis(400));
    idle.tick().await;
    let mut exited = None;
    let mut closed = false;
    while exited.is_none() || !closed {
        tokio::select! {
            chunk = lines_out.recv(), if !closed => match chunk {
                Some(chunk) => {
                    rest.push_str(&strip_vt(&chunk).replace('\r', "\n"));
                    let mut parts: Vec<String> = rest.split('\n').map(str::to_owned).collect();
                    rest = parts.pop().unwrap_or_default();
                    for line in parts {
                        say(&line, &mut last);
                    }
                }
                None => closed = true,
            },
            _ = idle.tick() => {
                if !js::trim(&rest).is_empty() {
                    let text = std::mem::take(&mut rest);
                    say(&text, &mut last);
                    if ASKS.is_match(&text) {
                        session.emit(json!({"type": "prompt", "text": ""}));
                    }
                }
            }
            _ = kill_receive.recv() => { let _ = child.start_kill(); }
            status = child.wait(), if exited.is_none() => exited = Some(status.map_err(|error| Error::new(error.to_string()))?),
        }
    }
    session.set_input(None);
    if !js::trim(&rest).is_empty() {
        say(&rest, &mut last);
    }
    let code = exited.and_then(|status| status.code()).unwrap_or(-1);
    if code != 0 {
        let said = ADDRESS.replace_all(&last, "");
        return Err(Error::new(if session.cancelled() { cancelled_words.to_owned() } else { format!("{}{}", tool.failure, js::head(&said, 300)) }));
    }
    Ok(())
}
