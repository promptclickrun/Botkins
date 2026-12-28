//! A voice call and the bot's work, side by side ("voice-call-v1", `mobile/link-host/voice-call.mjs`). A call can
//! start while the bot works on something, and goes on while it does. This decides what the voice knows and says
//! about that work: how it is going, whether a correction was taken in or waits, what the bot needs from the person,
//! and the result, once. Every call this host runs goes through here: the window's own, a phone's ChatGPT voice and
//! the window's call with another computer.
//!
//! Each of those is a [`CallHost`]: how to read the chat, send to it, stop it and tell the voice something. Nothing
//! here talks to a provider, and ending a call never stops the bot's work. The contract is VOICE.md, "Calls and the
//! bot's work"; contracts/voice-call-v1.json holds the golden cases.
//!
//! A call from a car ("voice-place-v1", VOICE.md, "A call from the car"; contracts/voice-place-v1.json) is the same
//! call, and nothing said in it sends the person to a screen: they are driving.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::{Arc, LazyLock, Weak},
    time::Duration,
};

use bk_a2ui::avatar::intent_from_tool_step;
use bk_base::{Json, Map, Result, Value, js, json};
use bk_core::BoxFuture;
use bk_state::{Doc, Message, Rows, Run, Step};
use bk_talk::silent_reply::is_silent_message;
use fancy_regex::Regex;
use parking_lot::Mutex;
use tokio::{sync::oneshot, task::AbortHandle, time::Instant};

use crate::{
    jsre::{re, replace_all, test},
    speak::{SPOKEN_REPLY, cut_for_speech, speakable},
};

/// The capability of a host that gives a live voice `bot_status` and `stop_bot` when a client asks (`call: true`),
/// and ties a spoken result to the written one.
pub const VOICE_CALL: &str = "voice-call-v1";
/// What the app tells the voice by itself starts with this, so it is never taken for the person's words.
pub const UPDATE: &str = "[Botkins update]";

/// The capability of a host that takes `place: "car"` for a call ("voice-place-v1").
pub const VOICE_PLACE: &str = "voice-place-v1";
/// What a voice is told first in a call from a car. It names no tool, so a ChatGPT voice is told it too.
pub const DRIVING: &str = "The person is driving. Keep every answer to a sentence or two unless they ask for more. Never ask them to read, tap or open anything on a phone or a computer. An approval, a question or a form that waits for them can wait until the drive is over: say so, and never approve or answer it for them.";
/// Why something failed isn't said in a car: an error's own words can tell the person to open a setting. A turn that
/// failed keeps its reason in the chat.
const WHY_LATER: &str = "The reason is in the chat, for after the drive.";
/// What a car is told after something that didn't work and left no reason in the chat.
const TRY_LATER: &str = "Try again in a moment, or leave it until the drive is over.";

/// The tools a voice has beside `ask_bot`: `bot_status`, which only reads how the work is going, and `stop_bot`,
/// which does what the Stop button does.
pub fn call_tools() -> [Value; 2] {
    let nothing = || json!({"type": "object", "properties": {}, "additionalProperties": false});
    [
        json!({
            "name": "bot_status",
            "description": "How the bot's work is going right now: what was asked, what is done, what it is doing, and anything that waits for the person. Instant, and it never disturbs the work. Use it for every question about progress (\"how is it going?\", \"are you done?\", \"what are you doing?\"), and answer from what it returns.",
            "parameters": nothing(),
        }),
        json!({
            "name": "stop_bot",
            "description": "Stops the work the bot is doing now. Only when the person clearly asks to stop the work itself. Never because they said stop, wait or quiet while you were speaking, went silent, or are hanging up. If you aren't sure which they mean, ask first.",
            "parameters": nothing(),
        }),
    ]
}

/// Whether a line a provider wrote down as the person's is one of the app's updates (or its first words, while it
/// still comes in).
pub fn is_update(text: &str) -> bool {
    let line = js::trim(text);
    line.starts_with(UPDATE) || (js::len(line) > 3 && UPDATE.starts_with(line))
}

/// How long `ask_bot` waits for the reply before the voice is told the work goes on and gets the reply later.
/// OpenAI and Azure keep talking while a tool runs. The others hold the conversation until it answers, so they get
/// the word sooner.
pub fn ask_wait(provider: &str) -> Duration {
    Duration::from_millis(if matches!(provider, "openai" | "azure") { 45_000 } else { 12_000 })
}

// ── Words ───────────────────────────────────────────────────────────────────────────────────────

static SPACES: LazyLock<Regex> = LazyLock::new(|| re(r"\s+", "g"));
static NAMED_KEY: LazyLock<Regex> = LazyLock::new(|| re(r"\b(?:sk|ek|xi|ghp|gho|xox[a-z])[-_][A-Za-z0-9_-]{6,}", "g"));
static LONG_TOKEN: LazyLock<Regex> = LazyLock::new(|| re(r"[A-Za-z0-9_\-+/=]{40,}", "g"));

/// One short line about the work. Anything shaped like a key is left out: it goes to a voice provider.
fn brief(text: &str, max: usize) -> String {
    let mut line = replace_all(&SPACES, &speakable(text), " ");
    for pattern in [&NAMED_KEY as &Regex, &LONG_TOKEN] {
        line = replace_all(pattern, &line, "•••");
    }
    let line = js::trim(&line);
    if js::len(line) > max { format!("{}…", js::trim_end(js::head(line, max))) } else { line.to_owned() }
}

fn closed(text: &str) -> String {
    if text.ends_with(['.', '!', '?', '…']) { text.to_owned() } else { format!("{text}.") }
}

// Talk by turns has no model that could pick a tool, and an older computer gives its voice only ask_bot. These few
// plain English phrases are answered here; anything else goes to the bot, so another language only loses the shortcut.
const LEAD: &str = "(?:(?:so|ok|okay|hey|hi|um|uh|well|and|alright|right|please|quick question)[, ]+)*";
const TAIL: &str = "(?:[, ]+(?:now|right now|so far|yet|please|over there|then|today))*";

static STATUS: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"how(?:'s|s| is| are| did| has)? (?:it|that|this|things|everything|you|we|the (?:work|task|job|build|fix))(?: (?:go|going|coming(?: along)?|doing|looking|progressing|been going))",
        r"(?:what(?:'s|s| is) (?:the |your )?(?:status|progress|latest)|(?:any|got any) (?:updates?|progress)|status(?: update| report)?|progress(?: update| report)?)",
        r"(?:what(?:'s|s| is) (?:happening|going on)|what are you (?:doing|working on|up to))",
        r"are (?:you|we) (?:done|finished|ready|still (?:working|there|on it|going|at it))(?: (?:with|on) (?:it|that|this))?",
        r"(?:is|has) (?:it|that|this) (?:all )?(?:done|finished|ready|complete|completed|still (?:running|working|going))",
        r"how (?:far (?:along )?(?:are you|did you get|have you got(?:ten)?)|much longer(?: will (?:it|that|this) (?:take|be))?|much is left)",
        r"where are (?:you|we)(?: (?:at|up to))?(?: with (?:it|that|this))?",
    ]
    .iter()
    .map(|phrase| re(&format!("^{LEAD}{phrase}{TAIL}$"), ""))
    .collect()
});

static STOP: LazyLock<Vec<Regex>> = LazyLock::new(|| {
    [
        r"(?:stop|quit|abort|end|cancel) (?:the |this |that |your )?(?:work|working|task|job|turn|run)(?: on (?:it|that|this))?",
        r"(?:stop|quit|cancel|abort) what(?:'re| are|ever) you(?:'re| are)? (?:doing|working on)",
        r"stop (?:what you'?re doing|doing (?:that|it|this))",
    ]
    .iter()
    .map(|phrase| re(&format!("^{LEAD}(?:can you |could you |i want you to )?{phrase}{TAIL}$"), ""))
    .collect()
});

static LAST_MARKS: LazyLock<Regex> = LazyLock::new(|| re(r"[.?!…]+\s*$", "g"));

fn plain(text: &str) -> String {
    let lower = text.to_lowercase().replace(['’', '‘'], "'");
    let open = replace_all(&LAST_MARKS, &lower, "");
    js::trim(&replace_all(&SPACES, &open, " ")).to_owned()
}

/// Whether the whole of what was said asks how the work is going.
pub fn is_status_question(text: &str) -> bool {
    let said = plain(text);
    STATUS.iter().any(|pattern| test(pattern, &said))
}

/// Whether the whole of what was said clearly asks to stop the work. A bare "stop" doesn't: it may mean the voice.
pub fn is_stop_request(text: &str) -> bool {
    let said = plain(text);
    STOP.iter().any(|pattern| test(pattern, &said))
}

// ── What the chat shows about the work ──────────────────────────────────────────────────────────

/// Something that waits for the person.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ask {
    pub id: String,
    pub kind: String,
    pub title: String,
    /// Only the owner may see what it is, and this caller isn't them.
    pub owner: bool,
}

impl Ask {
    fn of(value: &Value) -> Self {
        let text = |key: &str| value.text(key).unwrap_or_default().to_owned();
        Self { id: text("id"), kind: text("kind"), title: text("title"), owner: value.truthy("owner") }
    }
}

/// What waits for the person in a chat, among the requests that are open. A member isn't told what only the owner may
/// see, just that it waits.
pub fn asks_of(requests: &[Value], chat_id: &str, member: bool) -> Vec<Ask> {
    asks_for_person(requests, chat_id, member.then_some(""))
}

/// A delegated wait is announced in its parent chat, never answered or read aloud by the voice model.
pub fn asks_for_person(requests: &[Value], chat_id: &str, member: Option<&str>) -> Vec<Ask> {
    requests
        .iter()
        .filter(|request| request.text("chatId") == Some(chat_id))
        .filter(|request| !request.truthy("worker") || member.is_none_or(|person| !person.is_empty() && request.at("askedBy").text("memberId") == Some(person)))
        .map(|request| {
            let mut ask = Ask::of(request);
            if request.truthy("worker") {
                ask.title.clear();
            }
            if member.is_some() && (request.truthy("ownerOnly") || ask.kind == "permission" || ask.kind == "secure") {
                ask = Ask { id: ask.id, kind: "permission".to_owned(), title: String::new(), owner: true };
            }
            ask
        })
        .collect()
}

/// A message that waits for the turn under way to end.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Waiting {
    pub text: String,
    pub voice_id: Option<String>,
    /// The turn under way can't take it in.
    pub steer_failed: bool,
}

impl Waiting {
    pub fn of(value: &Value) -> Self {
        Self {
            text: value.text("text").unwrap_or_default().to_owned(),
            voice_id: value.text("voiceId").map(str::to_owned),
            steer_failed: value.truthy("steerFailed"),
        }
    }
}

/// What one client knows of a chat now.
pub struct View<'a> {
    /// A turn runs.
    pub busy: bool,
    /// That turn, when known.
    pub run: Option<&'a Run>,
    /// This chat's turns, in any order.
    pub runs: Vec<&'a Run>,
    /// A run of the chat's messages ending at the newest, the first of them at `from` in the chat.
    pub messages: &'a Rows<Message>,
    pub from: usize,
    pub asks: Vec<Ask>,
    pub queued: Vec<Waiting>,
    /// Whether a message can reach the turn under way, where that is known.
    pub steerable: Option<bool>,
    /// What the turn under way says it is doing.
    pub intent: Option<&'a str>,
    /// The chat's own to-do list.
    pub todos: &'a Value,
}

/// A [`View`] that holds its own rows: a chat as another computer hands it over.
#[derive(Debug, Default)]
pub struct Snapshot {
    pub busy: bool,
    pub run: Option<Run>,
    pub runs: Vec<Run>,
    pub messages: Rows<Message>,
    pub from: usize,
    pub asks: Vec<Ask>,
    pub queued: Vec<Waiting>,
    pub steerable: Option<bool>,
    pub intent: Option<String>,
    pub todos: Value,
}

fn object(value: &Value) -> Map {
    value.as_object().cloned().unwrap_or_default()
}

fn run_of(value: &Value) -> Run {
    let mut map = object(value);
    let steps = map.shift_remove("steps");
    let mut run = Run::from_map(map);
    if let Some(Value::Array(steps)) = steps {
        run.steps = Rows::from(steps.iter().map(|step| Step::from_map(object(step))).collect::<Vec<_>>());
    }
    run
}

impl Snapshot {
    /// `{ busy, run?, runs, messages, from?, asks, queued, steerable?, intent?, todos? }`, as the JavaScript passes it.
    pub fn from_value(value: &Value) -> Self {
        let run = value.at("run");
        Self {
            busy: value.truthy("busy"),
            run: run.is_object().then(|| run_of(run)),
            runs: value.list("runs").iter().map(run_of).collect(),
            messages: Rows::from(value.list("messages").iter().map(|message| Message::from_map(object(message))).collect::<Vec<_>>()),
            from: value.at("from").as_u64().unwrap_or(0) as usize,
            asks: value.list("asks").iter().map(Ask::of).collect(),
            queued: value.list("queued").iter().map(Waiting::of).collect(),
            steerable: value.at("steerable").as_bool(),
            intent: value.text("intent").map(str::to_owned),
            todos: value.at("todos").clone(),
        }
    }

    pub fn view(&self) -> View<'_> {
        View {
            busy: self.busy,
            run: self.run.as_ref(),
            runs: self.runs.iter().collect(),
            messages: &self.messages,
            from: self.from,
            asks: self.asks.clone(),
            queued: self.queued.clone(),
            steerable: self.steerable,
            intent: self.intent.as_deref(),
            todos: &self.todos,
        }
    }
}

/// How far back the lines of a turn are looked for. A long chat is read from its end only, and the pages before it
/// stay on the disk.
const LOOK_BACK: usize = 512;

/// The newest messages, oldest first.
fn recent<'a>(view: &View<'a>) -> bk_state::Iter<'a, Message> {
    view.messages.since(view.messages.len().saturating_sub(LOOK_BACK))
}

/// The messages from `at` (a place in the chat) on, among the newest.
fn since<'a>(view: &View<'a>, at: usize) -> bk_state::Iter<'a, Message> {
    view.messages.since(at.saturating_sub(view.from).max(view.messages.len().saturating_sub(LOOK_BACK)))
}

fn is_answer(message: &Message, run_id: &str) -> bool {
    message.role == "assistant" && message.run_id.as_deref() == Some(run_id) && !js::trim(message.words()).is_empty() && !is_silent_message(message)
}

/// How the work is going.
struct Doing {
    working: bool,
    request: String,
    done: Vec<String>,
    steps: usize,
    kinds: Vec<String>,
    now: String,
    said: String,
    asks: Vec<Ask>,
    waiting: usize,
}

fn doing(view: &View) -> Doing {
    let run = view.run.filter(|_| view.busy);
    let asked = run.and_then(|run| {
        recent(view).find(|message| message.role == "user" && message.run_id.as_deref() == Some(run.id.as_str()) && !message.extra.truthy("taskUpdate"))
    });
    let steps: Vec<&Step> = run.map(|run| run.steps.iter().filter(|step| !step.extra.truthy("background")).collect()).unwrap_or_default();
    let todos = run.map(|run| run.extra.list("todos")).filter(|todos| !todos.is_empty()).unwrap_or_else(|| view.todos.as_array().map_or(&[], Vec::as_slice));
    let in_progress = todos.iter().find(|todo| todo.text("status") == Some("in_progress"));
    let running = |step: &&Step| step.status.as_deref() == Some("Running");
    let mut finished = 0;
    let mut kinds: Vec<String> = Vec::new();
    for step in steps.iter().filter(|step| !running(step)) {
        finished += 1;
        let text = |part: &Option<String>| part.as_deref().map_or(Value::Null, |part| json!(part));
        let kind = intent_from_tool_step(&text(&step.name), &text(&step.label));
        if !kind.is_empty() && kind != "Working" && !kinds.contains(&kind) {
            kinds.push(kind);
        }
    }
    let said = run.and_then(|run| recent(view).rev().find(|message| is_answer(message, &run.id)));
    let request = asked.map(Message::words).filter(|words| !words.is_empty()).or_else(|| run.and_then(|run| run.title.as_deref()));
    let done: Vec<String> = if view.busy {
        let done: Vec<&Value> = todos.iter().filter(|todo| todo.text("status") == Some("done")).collect();
        done[done.len().saturating_sub(5)..].iter().map(|todo| brief(todo.text("title").unwrap_or_default(), 80)).collect()
    } else {
        Vec::new()
    };
    let now = if view.busy {
        let now = view
            .intent
            .filter(|intent| !intent.is_empty())
            .or_else(|| in_progress.and_then(|todo| todo.text("title")).filter(|title| !title.is_empty()))
            .unwrap_or_else(|| if steps.iter().any(running) { "using a tool" } else { "" });
        brief(now, 100)
    } else {
        String::new()
    };
    Doing {
        working: view.busy,
        request: brief(request.unwrap_or_default(), 300),
        done,
        steps: finished,
        kinds,
        now,
        said: brief(said.map(Message::words).unwrap_or_default(), 300),
        asks: view.asks.iter().map(|ask| Ask { title: brief(&ask.title, 200), ..ask.clone() }).collect(),
        waiting: view.queued.len(),
    }
}

/// What the bot needs, and where the person answers it, or in a car that it waits. The voice can't answer for them.
fn needs(ask: &Ask, name: &str, drives: bool) -> String {
    if ask.owner {
        return format!("{name} is waiting for the owner's approval before it can go on. Only the owner can give it.");
    }
    let what = cut_for_speech(&speakable(&ask.title), 200);
    let lead = if ask.kind == "permission" { format!("{name} needs your approval before it can go on") } else { format!("{name} has a question for you") };
    let what = if what.is_empty() { ".".to_owned() } else { format!(": {}", closed(&what)) };
    // In a car, the sentence is the one a phone puts in its place for an older computer (`carWords`).
    let whereto = if drives {
        "It can wait in the chat until the drive is over. Nothing is approved by voice."
    } else {
        "It is on screen in the chat, where you can answer it. I can't answer it for you."
    };
    format!("{lead}{what} {whereto}")
}

/// When the voice says what the bot says next, after something it needs.
fn once(drives: bool) -> &'static str {
    if drives { "it is answered" } else { "you have" }
}

/// The state in a few plain sentences, for the voice to answer from.
pub fn describe_call(view: &View, name: &str) -> String {
    described(view, name, false)
}

fn described(view: &View, name: &str, drives: bool) -> String {
    let state = doing(view);
    let mut parts = Vec::new();
    if state.working {
        let on = if state.request.is_empty() { ".".to_owned() } else { format!(" on this request: \"{}\".", state.request) };
        parts.push(format!("{name} is working{on}"));
        let kinds = if state.kinds.is_empty() { String::new() } else { format!(" ({})", state.kinds.join(", ").to_lowercase()) };
        let steps = match state.steps {
            0 => String::new(),
            1 => format!("1 step{kinds}"),
            many => format!("{many} steps{kinds}"),
        };
        if !state.done.is_empty() {
            let taken = if steps.is_empty() { String::new() } else { format!(" {steps} taken.") };
            parts.push(format!("Done so far: {}.{taken}", state.done.join("; ")));
        } else if steps.is_empty() {
            parts.push("It has just begun.".to_owned());
        } else {
            parts.push(format!("Done so far: {steps}."));
        }
        if !state.now.is_empty() {
            parts.push(format!("Right now: {}", closed(&state.now)));
        }
        if !state.said.is_empty() {
            parts.push(format!("Its last update: \"{}\"", state.said));
        }
    } else {
        parts.push(format!("{name} isn't working on anything right now."));
    }
    parts.extend(state.asks.iter().map(|ask| needs(ask, name, drives)));
    match state.waiting {
        0 => {}
        1 => parts.push("One message waits for its turn.".to_owned()),
        many => parts.push(format!("{many} messages wait for their turn.")),
    }
    parts.join(" ")
}

/// What a live voice is told about calls and work, as paragraphs for its instructions. `tools`: it has `bot_status`
/// and `stop_bot` (an older client doesn't). `view`: the chat as the call starts. `drives`: the call is from a car.
pub fn call_instructions(name: &str, view: &View, tools: bool, drives: bool) -> Vec<String> {
    let mut out = Vec::new();
    if tools {
        out.push(format!(
            "The person can talk with you while {name} works. For how it is going, what is done or what is happening, call bot_status and answer from it in a sentence or two: it is instant. Never use ask_bot for that, and never answer it from memory. \
             When they correct, add to or change what {name} is doing, call ask_bot at once with their words. It says whether {name} took that in now or whether it waits: say exactly that, and never that something is changed or done before you are told so. \
             Call stop_bot only when they clearly ask to stop the work. Hanging up doesn't stop it."
        ));
    }
    let answered = if drives { "that can wait until the drive is over" } else { "the person gives it on their screen" };
    out.push(format!(
        "A message that starts with {UPDATE} comes from the app, not from the person. Tell the person what it says, once, in your own words, and call no tool for it. When it says {name} needs an approval or an answer, {answered}: you can't approve or answer for them."
    ));
    if view.busy || !view.asks.is_empty() {
        let then = if tools { " That was then: things have moved on since." } else { "" };
        out.push(format!("When this call began: {}{then}", described(view, name, drives)));
    }
    out
}

// ── One call ────────────────────────────────────────────────────────────────────────────────────

/// What sending the person's words did.
#[derive(Default)]
pub struct Sending {
    /// The busy setting they went with, where known.
    pub delivery: Option<String>,
    /// Settles when the turn they started ends. Absent for words that wait, or join the turn under way.
    pub done: Option<BoxFuture<Result<()>>>,
}

/// What comes with words for the voice to say.
#[derive(Clone)]
pub struct Told {
    /// The turn whose written reply the words are.
    pub run_id: Option<String>,
    wanted: Arc<dyn Fn() -> bool + Send + Sync>,
}

impl Told {
    /// False once the person was told another way while the words waited: then they aren't said.
    pub fn wanted(&self) -> bool {
        (self.wanted)()
    }
}

/// What one call with one chat is held by.
pub trait CallHost: Send + Sync + 'static {
    /// Hands `then` the chat as it is now. It isn't called while the chat isn't known (a lost connection): nothing is
    /// concluded from that.
    fn read(&self, then: &mut dyn FnMut(&View<'_>));
    /// Sends the person's words as a typed message would go. `voice_id` is how their line is found in the chat.
    fn send(&self, text: String, voice_id: String) -> BoxFuture<Result<Sending>>;
    /// The Stop button.
    fn stop(&self) -> BoxFuture<Result<()>>;
    /// Gives the voice something to say when nobody is speaking. False when it can't be told now.
    fn tell(&self, text: String, about: Told) -> BoxFuture<bool>;
    /// Whether this caller sent that message (a shared chat).
    fn mine(&self, message: &Message) -> bool {
        !message.extra.truthy("author")
    }
}

const TAKE: Duration = Duration::from_millis(2500);
const RETRY: Duration = Duration::from_millis(3000);
const RETRIES: usize = 10;

/// How a call is made.
pub struct CallOptions {
    /// The bot's name.
    pub name: String,
    /// How long `ask_bot` waits for the reply ([`ask_wait`]).
    pub wait: Duration,
    /// How long the end of a turn waits for its reply.
    pub settle: Duration,
    /// The person is driving ("voice-place-v1").
    pub drives: bool,
}

impl CallOptions {
    pub fn new(name: impl Into<String>, wait: Duration) -> Self {
        Self { name: name.into(), wait, settle: Duration::from_millis(1500), drives: false }
    }
}

/// Why a turn is one whose result this call says.
#[derive(Clone, Copy, Debug, PartialEq)]
enum How {
    /// It ran when the call began.
    Before,
    /// The voice asked for it.
    Asked,
    /// It took the voice's words in.
    Taken,
    /// The person typed its request.
    Typed,
    /// A turn the followed one left work to.
    Child,
}

/// Words this call sent.
struct Entry {
    id: u64,
    voice_id: String,
    text: String,
    /// Where the chat ended when they went.
    from: usize,
    sending: bool,
    delivery: Option<String>,
    /// The turn they started.
    run_id: Option<String>,
    /// Taken in by the turn under way: whether that is a computer task.
    taken: Option<bool>,
    ended: bool,
    failed: Option<String>,
}

/// A tool call that waits to be answered.
struct Waiter {
    id: u64,
    entry: u64,
    /// A turn ran when the words went.
    busy: bool,
    was: Option<String>,
    late: bool,
    answer: oneshot::Sender<String>,
    timers: Vec<u64>,
}

/// Something the voice hasn't been told.
struct Unsaid {
    id: u64,
    text: String,
    run_id: Option<String>,
    tries: usize,
}

/// The turns of the chat when the call was first able to read it.
struct Began {
    /// Turns that had ended before the call: never said.
    old: HashSet<String>,
    newest: i64,
}

#[derive(Default)]
struct Inner {
    began: Option<Began>,
    /// Turns this call says the result of, in the order they were noted.
    turns: Vec<(String, How)>,
    /// Turns whose result was given to the voice, or that have none to give.
    told: HashSet<String>,
    asked: HashSet<String>,
    sent: Vec<Entry>,
    waiters: Vec<Waiter>,
    unsaid: Vec<Unsaid>,
    /// The newest result, until the person asks for something else.
    last: String,
    quiet_since: HashMap<String, Instant>,
    timers: HashMap<u64, AbortHandle>,
    number: u64,
    over: bool,
}

impl Inner {
    fn next(&mut self) -> u64 {
        self.number += 1;
        self.number
    }

    fn how(&self, run: &str) -> Option<How> {
        self.turns.iter().find(|(id, _)| id == run).map(|(_, how)| *how)
    }

    fn note(&mut self, run: &str, how: How) {
        match self.turns.iter_mut().find(|(id, _)| id == run) {
            Some(known) => known.1 = how,
            None => self.turns.push((run.to_owned(), how)),
        }
    }

    fn entry(&self, id: u64) -> Option<&Entry> {
        self.sent.iter().find(|entry| entry.id == id)
    }

    fn cancel(&mut self, timer: u64) {
        if let Some(timer) = self.timers.remove(&timer) {
            timer.abort();
        }
    }

    fn answer(&mut self, waiter: u64, text: &str) {
        let Some(at) = self.waiters.iter().position(|known| known.id == waiter) else { return };
        let waiter = self.waiters.remove(at);
        for timer in waiter.timers {
            self.cancel(timer);
        }
        let _ = waiter.answer.send(text.to_owned());
    }

    /// Takes what the voice hasn't been told, for the answer it is about to get.
    fn take_unsaid(&mut self) -> String {
        self.unsaid.drain(..).map(|item| item.text).collect::<Vec<_>>().join("\n\n")
    }

    /// Finds the lines of the words this call sent, and with them the turns they went to.
    fn find_sent(&mut self, view: &View) {
        let mut noted = Vec::new();
        for entry in &mut self.sent {
            if entry.run_id.is_some() || entry.taken.is_some() {
                continue;
            }
            let line = recent(view).rev().find(|message| message.role == "user" && message.extra.text("voiceId") == Some(entry.voice_id.as_str()));
            let Some(line) = line else { continue };
            if let Some(run) = &line.run_id {
                entry.run_id = Some(run.clone());
                noted.push((run.clone(), How::Asked));
            } else if let Some(run) = line.extra.text("steeredRunId").filter(|run| !run.is_empty()) {
                entry.taken = Some(line.extra.at("computerSteer") == &Value::Bool(true));
                noted.push((run.to_owned(), How::Taken));
            }
        }
        for (run, how) in noted {
            if how == How::Asked || self.how(&run).is_none() {
                self.note(&run, how);
            }
        }
    }

    fn describe(&self, view: &View, name: &str, drives: bool) -> String {
        let finished = if self.last.is_empty() || view.busy { String::new() } else { format!(" It finished, and said: {}", self.last) };
        format!("{}{finished}", described(view, name, drives))
    }
}

/// The chat as words come in, and the answer they get without being sent.
struct Before {
    answer: Option<String>,
    busy: bool,
    run: Option<String>,
    /// Where the chat ends.
    end: usize,
}

/// How a followed turn ended: words to say, or nothing to say (`quiet`; a waiting request still gets the words).
struct Outcome {
    text: Option<String>,
    quiet: bool,
}

/// One call with one chat. Its holder calls [`Self::changed`] whenever the chat may have changed. It needs a Tokio
/// runtime; it has a timer only while something is due.
pub struct VoiceCall {
    host: Arc<dyn CallHost>,
    name: String,
    wait: Duration,
    settle: Duration,
    drives: bool,
    inner: Mutex<Inner>,
    me: Weak<VoiceCall>,
}

impl VoiceCall {
    pub fn new(host: Arc<dyn CallHost>, options: CallOptions) -> Arc<Self> {
        let CallOptions { name, wait, settle, drives } = options;
        Arc::new_cyclic(|me| Self { host, name, wait, settle, drives, inner: Mutex::new(Inner::default()), me: me.clone() })
    }

    /// The call began: what runs now is followed, what ended before is not said.
    pub fn begin(&self) {
        self.changed();
    }

    /// The call ended. The bot's work goes on; only this call stops listening.
    pub fn end(&self) {
        let mut inner = self.inner.lock();
        if inner.over {
            return;
        }
        inner.over = true;
        for (_, timer) in inner.timers.drain() {
            timer.abort();
        }
        for waiter in std::mem::take(&mut inner.waiters) {
            let _ = waiter.answer.send("The call ended. The answer will be in the chat.".to_owned());
        }
        inner.unsaid.clear();
    }

    fn after(&self, inner: &mut Inner, wait: Duration, then: impl FnOnce(&Arc<Self>) + Send + 'static) -> u64 {
        let id = inner.next();
        let call = self.me.clone();
        let task = tokio::spawn(async move {
            tokio::time::sleep(wait).await;
            let Some(call) = call.upgrade() else { return };
            {
                let mut inner = call.inner.lock();
                inner.timers.remove(&id);
                if inner.over {
                    return;
                }
            }
            then(&call);
        });
        inner.timers.insert(id, task.abort_handle());
        id
    }

    /// Reads the chat, where it is known.
    fn look<T>(&self, then: impl FnOnce(&View) -> T) -> Option<T> {
        let mut then = Some(then);
        let mut out = None;
        self.host.read(&mut |view| {
            if let Some(then) = then.take() {
                out = Some(then(view));
            }
        });
        out
    }

    // ── The person's words ──────────────────────────────────────────────────────────────────────

    /// `ask_bot`: the person's request, correction or addition, sent as a typed message. Answers with the reply, or
    /// with what became of the words: taken in now, waiting, or still being worked on. `voice_id` is asked for only
    /// when something is sent.
    pub async fn ask(&self, request: &str, voice_id: impl FnOnce() -> String + Send) -> String {
        let text = js::head(js::trim(request), 32_000).to_owned();
        if text.is_empty() {
            return "The request was empty.".to_owned();
        }
        if text.contains(UPDATE) {
            return "That was an update for the person, not a request. Nothing was sent. Tell them what it says.".to_owned();
        }
        self.changed();
        let late = self.inner.lock().take_unsaid();
        let asks_how = is_status_question(&text);
        let read = |view: &View| {
            let inner = self.inner.lock();
            let has_something = view.busy || !view.asks.is_empty();
            let answer = (asks_how && (has_something || !late.is_empty() || !inner.last.is_empty())).then(|| {
                let described = (late.is_empty() || has_something).then(|| inner.describe(view, &self.name, self.drives));
                [Some(late.clone()).filter(|late| !late.is_empty()), described].into_iter().flatten().collect::<Vec<_>>().join("\n\n")
            });
            Before { answer, busy: view.busy, run: view.run.map(|run| run.id.clone()), end: view.from + view.messages.len() }
        };
        let before = self.look(read).unwrap_or_else(|| Before { busy: false, ..read(&Snapshot::default().view()) });
        if let Some(answer) = before.answer {
            return answer;
        }
        let Before { busy, run: was, end: from, .. } = before;
        if busy && is_stop_request(&text) {
            return self.stop_work().await;
        }
        let voice_id = voice_id();
        let entry = {
            let mut inner = self.inner.lock();
            let id = inner.next();
            inner.sent.push(Entry {
                id,
                voice_id: voice_id.clone(),
                text: text.clone(),
                from,
                sending: true,
                delivery: None,
                run_id: None,
                taken: None,
                ended: false,
                failed: None,
            });
            inner.last.clear();
            id
        };
        let with_late = |answer: String| if late.is_empty() { answer } else { format!("{late}\n\n{answer}") };
        match self.host.send(text, voice_id).await {
            Ok(sending) => {
                if let Some(known) = self.inner.lock().sent.iter_mut().find(|known| known.id == entry) {
                    known.delivery = sending.delivery;
                }
                if let Some(done) = sending.done {
                    let call = self.me.clone();
                    tokio::spawn(async move {
                        let ended = done.await;
                        let Some(call) = call.upgrade() else { return };
                        if let Some(known) = call.inner.lock().sent.iter_mut().find(|known| known.id == entry) {
                            known.ended = true;
                            known.failed = ended.err().map(|error| error.message().to_owned());
                        }
                        call.changed();
                    });
                }
            }
            Err(error) => {
                self.inner.lock().sent.retain(|known| known.id != entry);
                if self.drives {
                    return with_late(format!("The message didn't reach the bot. {TRY_LATER}"));
                }
                let why = Some(error.message()).filter(|why| !why.is_empty()).unwrap_or("the computer didn't answer.");
                return with_late(format!("The message didn't reach the bot: {why}"));
            }
        }
        let answer = {
            let mut inner = self.inner.lock();
            if inner.over {
                return "The call ended. The answer will be in the chat.".to_owned();
            }
            let (tell, answer) = oneshot::channel();
            let id = inner.next();
            let mut timers = vec![self.after(&mut inner, self.wait, move |call| call.still_working(id))];
            if busy {
                timers.push(self.after(&mut inner, TAKE, move |call| {
                    if let Some(waiter) = call.inner.lock().waiters.iter_mut().find(|waiter| waiter.id == id) {
                        waiter.late = true;
                    }
                    call.changed();
                }));
            }
            inner.waiters.push(Waiter { id, entry, busy, was, late: false, answer: tell, timers });
            if let Some(known) = inner.sent.iter_mut().find(|known| known.id == entry) {
                known.sending = false;
            }
            answer
        };
        self.changed();
        with_late(answer.await.unwrap_or_default())
    }

    /// `bot_status`: from the chat as it is now. Sends nothing.
    pub fn status(&self) -> String {
        if self.look(|_| ()).is_none() {
            return "The chat can't be read right now. Try again in a moment.".to_owned();
        }
        self.changed();
        let late = self.inner.lock().take_unsaid();
        let drives = self.drives;
        self.look(|view| {
            if late.is_empty() { self.inner.lock().describe(view, &self.name, drives) } else { format!("{late}\n\n{}", described(view, &self.name, drives)) }
        })
        .unwrap_or(late)
    }

    /// `stop_bot`, the Stop button, and what came of it.
    pub async fn stop_work(&self) -> String {
        let running = self.look(|view| view.busy.then(|| view.run.map(|run| run.id.clone()))).flatten();
        let Some(id) = running else { return "Nothing is running, so there was nothing to stop.".to_owned() };
        if let Err(error) = self.host.stop().await {
            if self.drives {
                return format!("{} wasn't stopped. {TRY_LATER}", self.name);
            }
            let why = Some(error.message()).filter(|why| !why.is_empty()).unwrap_or("the computer didn't answer.");
            return format!("{} wasn't stopped: {why}", self.name);
        }
        let still = || self.look(|view| view.busy && (id.is_none() || view.run.is_none_or(|run| Some(&run.id) == id.as_ref()))).unwrap_or(true);
        let mut waited = Duration::ZERO;
        const STEP: Duration = Duration::from_millis(100);
        while still() && waited < TAKE && !self.inner.lock().over {
            tokio::time::sleep(STEP).await;
            waited += STEP;
        }
        let waiting = self.look(|view| view.queued.len()).unwrap_or(0);
        let next = if waiting > 0 { " What was waiting goes next." } else { "" };
        if still() { format!("{} was told to stop and is ending its work.{next}", self.name) } else { format!("{} stopped.{next}", self.name) }
    }

    fn still_working(&self, waiter: u64) {
        let was = {
            let inner = self.inner.lock();
            let Some(waiter) = inner.waiters.iter().find(|known| known.id == waiter) else { return };
            waiter.was.clone().filter(|_| inner.entry(waiter.entry).is_some_and(|entry| entry.run_id.is_some()))
        };
        let stopped = was.is_some_and(|was| self.look(|view| view.runs.iter().any(|run| run.id == was && run.status == "Stopped")).unwrap_or(false));
        let text = if stopped {
            format!("{} stopped the earlier work and is working on this now. I will tell you when it is done.", self.name)
        } else {
            format!("{} is still working on it. I will tell you when it is done.", self.name)
        };
        self.inner.lock().answer(waiter, &text);
    }

    // ── The chat changed ────────────────────────────────────────────────────────────────────────

    pub fn changed(&self) {
        let says = self.look(|view| {
            let mut inner = self.inner.lock();
            if inner.over {
                return Vec::new();
            }
            let inner = &mut *inner;
            if inner.began.is_none() {
                let running = view.run.filter(|_| view.busy);
                let old =
                    view.runs.iter().filter(|run| run.status != "Working" && running.is_none_or(|now| now.id != run.id)).map(|run| run.id.clone()).collect();
                let newest = view.runs.iter().map(|run| run.time).max().unwrap_or(0).max(0);
                inner.began = Some(Began { old, newest });
                if let Some(run) = running {
                    inner.note(&run.id, How::Before);
                }
            }
            let mut says = Vec::new();
            inner.find_sent(view);
            self.find_turns(inner, view);
            self.find_results(inner, view, &mut says);
            self.find_asks(inner, view, &mut says);
            self.find_outcomes(inner, view);
            says
        });
        for item in says.into_iter().flatten() {
            self.offer(item);
        }
    }

    /// Turns of this chat the person has a stake in: their own typed messages, and work a followed turn left running.
    fn find_turns(&self, inner: &mut Inner, view: &View) {
        let running = view.run.filter(|_| view.busy);
        for run in view.runs.iter().copied().chain(running) {
            let Some(began) = &inner.began else { return };
            if inner.how(&run.id).is_some() || began.old.contains(&run.id) {
                continue;
            }
            if let Some(parent) = run.extra.text("childOf").filter(|parent| !parent.is_empty()) {
                if inner.how(parent).is_some() {
                    inner.note(&run.id, How::Child);
                }
                continue;
            }
            // An older turn that a page of history brought in is not news.
            if run.time != 0 && run.time < began.newest {
                continue;
            }
            let id = Some(run.id.as_str());
            let typed = recent(view).any(|message| {
                message.role == "user"
                    && (message.run_id.as_deref() == id || message.extra.text("steeredRunId") == id)
                    && !message.extra.truthy("from")
                    && self.host.mine(message)
            });
            if typed {
                inner.note(&run.id, How::Typed);
            }
        }
    }

    /// A followed turn's end, or nothing while it isn't over.
    fn result_of(&self, inner: &mut Inner, view: &View, id: &str) -> Option<Outcome> {
        if view.busy && view.run.is_some_and(|run| run.id == id) {
            return None;
        }
        let run = view.runs.iter().find(|run| run.id == id);
        if run.map_or(view.busy, |run| run.status == "Working") {
            return None;
        }
        let child = inner.how(id) == Some(How::Child);
        if run.is_some_and(|run| run.extra.truthy("silent") || run.extra.truthy("noOutput")) || (child && run.is_none_or(|run| run.status != "Completed")) {
            return Some(Outcome { text: None, quiet: true });
        }
        let replies: Vec<&Message> = recent(view).filter(|message| is_answer(message, id)).collect();
        let finals = replies.iter().filter(|message| message.interim != Some(true)).map(|message| js::trim(message.words())).collect::<Vec<_>>().join("\n\n");
        let spoken = |text: &str| cut_for_speech(&speakable(text), SPOKEN_REPLY);
        if !finals.is_empty() {
            return Some(Outcome { text: Some(spoken(&finals)), quiet: false });
        }
        match run {
            Some(run) if run.status == "Stopped" => return Some(Outcome { text: Some(format!("{} was stopped before it finished.", self.name)), quiet: true }),
            Some(run) if run.status != "Completed" => {
                let why = run.detail.as_deref().filter(|detail| !detail.is_empty()).map_or_else(
                    || " was interrupted before it finished.".to_owned(),
                    |detail| {
                        if self.drives {
                            format!(" couldn't finish that. {WHY_LATER}")
                        } else {
                            format!(" couldn't finish that: {}", cut_for_speech(&speakable(detail), 300))
                        }
                    },
                );
                return Some(Outcome { text: Some(format!("{}{why}", self.name)), quiet: false });
            }
            _ => {}
        }
        // The end can arrive a moment before the reply does.
        let now = Instant::now();
        let since = inner.quiet_since.get(id).copied().unwrap_or(now);
        if now.duration_since(since) < self.settle {
            if !inner.quiet_since.contains_key(id) {
                self.after(inner, self.settle, |call| call.changed());
                inner.quiet_since.insert(id.to_owned(), since);
            }
            return None;
        }
        // A harness that left its reply marked as an update still has it said.
        Some(match replies.last() {
            Some(reply) => Outcome { text: Some(spoken(reply.words())), quiet: false },
            None => Outcome { text: Some(NOT_ANSWERED.to_owned()), quiet: true },
        })
    }

    fn find_results(&self, inner: &mut Inner, view: &View, says: &mut Vec<u64>) {
        for (id, how) in inner.turns.clone() {
            // A reply can come before the send that asked for it has returned: that request answers with it.
            if inner.told.contains(&id) || inner.sent.iter().any(|entry| entry.sending && entry.run_id.as_ref() == Some(&id)) {
                continue;
            }
            let Some(result) = self.result_of(inner, view, &id) else { continue };
            inner.told.insert(id.clone());
            if let Some(text) = result.text.as_ref().filter(|_| !result.quiet) {
                inner.last.clone_from(text);
            }
            let waiting: Vec<u64> = inner
                .waiters
                .iter()
                .filter(|waiter| inner.entry(waiter.entry).is_some_and(|entry| entry.run_id.as_ref() == Some(&id)))
                .map(|waiter| waiter.id)
                .collect();
            for waiter in &waiting {
                inner.answer(*waiter, result.text.as_deref().unwrap_or(NOT_ANSWERED));
            }
            let Some(text) = result.text.filter(|_| waiting.is_empty() && !result.quiet) else { continue };
            let lead = match how {
                How::Asked => " has now answered the request from a moment ago.",
                How::Child => " has more on your earlier request: work it started has finished.",
                How::Typed => " has answered a message in the chat.",
                How::Before | How::Taken => " has finished the work that was under way.",
            };
            let name = &self.name;
            says.push(say(inner, format!("{name}{lead} Tell the person this, as {name}: {text}"), Some(id)));
        }
        // A command that answers without a turn of its own: its reply is what came after it.
        let commands: Vec<(u64, String)> = inner
            .waiters
            .iter()
            .filter_map(|waiter| {
                let entry = inner.entry(waiter.entry).filter(|entry| entry.ended && entry.run_id.is_none() && entry.taken.is_none())?;
                let reply = since(view, entry.from).rev().find(|message| {
                    message.role == "assistant" && !message.extra.truthy("voiceId") && message.run_id.is_none() && !js::trim(message.words()).is_empty()
                });
                let text = match (&entry.failed, reply) {
                    (Some(why), _) if !why.is_empty() && self.drives => format!("{} couldn't do that. {TRY_LATER}", self.name),
                    (Some(why), _) if !why.is_empty() => format!("{} couldn't do that: {}", self.name, cut_for_speech(&speakable(why), 300)),
                    (_, Some(reply)) => cut_for_speech(&speakable(reply.words()), SPOKEN_REPLY),
                    _ => NOT_ANSWERED.to_owned(),
                };
                Some((waiter.id, text))
            })
            .collect();
        for (waiter, text) in commands {
            inner.answer(waiter, &text);
        }
    }

    /// Something the bot needs from the person: said once, by the request's own answer when one is waiting.
    fn find_asks(&self, inner: &mut Inner, view: &View, says: &mut Vec<u64>) {
        inner.asked.retain(|id| view.asks.iter().any(|ask| &ask.id == id));
        for ask in &view.asks {
            if !inner.asked.insert(ask.id.clone()) {
                continue;
            }
            let name = &self.name;
            let text = format!("{} I will tell you what {name} says once {}.", needs(ask, name, self.drives), once(self.drives));
            let waiting: Vec<u64> =
                inner.waiters.iter().filter(|waiter| inner.entry(waiter.entry).is_some_and(|entry| entry.run_id.is_some())).map(|waiter| waiter.id).collect();
            if waiting.is_empty() {
                says.push(say(inner, text, None));
            } else {
                for waiter in waiting {
                    inner.answer(waiter, &text);
                }
            }
        }
    }

    /// What became of the words the voice waits on.
    fn find_outcomes(&self, inner: &mut Inner, view: &View) {
        let name = &self.name;
        let also = match view.asks.as_slice() {
            [] => String::new(),
            [ask] => format!(" {}", needs(ask, name, self.drives)),
            _ => format!(
                " Several requests are waiting. {}",
                if self.drives { "They can wait until the drive is over." } else { "Open the chat to review each one." }
            ),
        };
        let outcomes: Vec<(u64, String)> = inner
            .waiters
            .iter()
            .filter_map(|waiter| {
                let entry = inner.entry(waiter.entry)?;
                let text = if let Some(computer) = entry.taken {
                    if computer {
                        "The active computer task received your correction. Wait for the result before describing what changed.".to_owned()
                    } else {
                        format!("{name} took that in now, as part of the work under way. It hasn't said what changed yet. I will tell you when it is done.{also}")
                    }
                } else if entry.run_id.is_some() {
                    if also.is_empty() {
                        return None;
                    }
                    format!("{} I will tell you what {name} says once {}.", js::trim(&also), once(self.drives))
                } else if waiter.busy {
                    let held = view.queued.iter().find(|item| item.voice_id.as_ref() == Some(&entry.voice_id) || js::trim(&item.text) == entry.text);
                    // An interrupted turn takes a moment to end, and these words start the next one.
                    let interrupts = entry.delivery.as_deref() == Some("interrupt");
                    let waits = held.is_some_and(|held| {
                        !interrupts && (held.steer_failed || entry.delivery.as_deref() == Some("queue") || (waiter.late && view.steerable != Some(true)))
                    });
                    if waits {
                        format!("That waits its turn: {name} gets to it when the work under way is done. I will tell you what it says.{also}")
                    } else if waiter.late && view.busy {
                        format!("That was sent, and {name} hasn't taken it in yet. It will at its next step, or when the work under way is done. I will tell you what it says.{also}")
                    } else {
                        return None;
                    }
                } else {
                    return None;
                };
                Some((waiter.id, text))
            })
            .collect();
        for (waiter, text) in outcomes {
            inner.answer(waiter, &text);
        }
    }

    // ── Telling the voice ───────────────────────────────────────────────────────────────────────

    /// Kept until the voice has it, so an answer it is about to get can bring it instead. It may still be connecting.
    fn offer(&self, item: u64) {
        let (text, run_id) = {
            let inner = self.inner.lock();
            let Some(found) = inner.unsaid.iter().find(|known| known.id == item).filter(|_| !inner.over) else { return };
            (format!("{UPDATE} {}", found.text), found.run_id.clone())
        };
        let call = self.me.clone();
        let wanted = move || {
            call.upgrade().is_some_and(|call| {
                let inner = call.inner.lock();
                !inner.over && inner.unsaid.iter().any(|known| known.id == item)
            })
        };
        let about = Told { run_id, wanted: Arc::new(wanted) };
        let told = self.host.tell(text, about.clone());
        let call = self.me.clone();
        tokio::spawn(async move {
            let took = told.await;
            let Some(call) = call.upgrade() else { return };
            if !about.wanted() {
                return;
            }
            let mut inner = call.inner.lock();
            let Some(at) = inner.unsaid.iter().position(|known| known.id == item) else { return };
            if took {
                inner.unsaid.remove(at);
                return;
            }
            inner.unsaid[at].tries += 1;
            if inner.unsaid[at].tries < RETRIES {
                call.after(&mut inner, RETRY, move |call| call.offer(item));
            }
        });
    }
}

const NOT_ANSWERED: &str = "The bot didn't answer that. Its reply, if any, is in the chat.";

/// Notes words to be said. The caller offers them once no lock is held.
fn say(inner: &mut Inner, text: String, run_id: Option<String>) -> u64 {
    let id = inner.next();
    inner.unsaid.push(Unsaid { id, text, run_id, tries: 0 });
    id
}

// ── Never over the person ───────────────────────────────────────────────────────────────────────

const QUIET: Duration = Duration::from_millis(1200);
const ANSWER: Duration = Duration::from_millis(4000);
/// Words that got no more words for this long are complete. Their provider doesn't always say so: it may write down a last
/// piece late (a full stop on its own) and never end it.
pub(crate) const IDLE: Duration = Duration::from_secs(3);
const EVERY: Duration = Duration::from_millis(250);

type Deliver = Box<dyn FnOnce() -> BoxFuture<bool> + Send>;

#[derive(Default)]
struct FloorState {
    queue: VecDeque<(Deliver, oneshot::Sender<bool>)>,
    /// The person speaks, and when their last word came.
    person: Option<Instant>,
    /// The voice speaks: when its last word came, and how long its sound goes on after it.
    voice: Option<(Instant, Duration)>,
    /// How many tools the voice waits for. It doesn't speak then, and says what they answer.
    tools: usize,
    /// The last word of either (the voice's sound may go on after its words).
    last: Option<Instant>,
    /// The voice answers the person first: until then.
    owed: Option<Instant>,
    polling: bool,
    over: bool,
}

impl FloorState {
    /// Ends the speech that has had no new words for long, at the time it was over.
    fn settle(&mut self, now: Instant) {
        if let Some(word) = self.person
            && now >= word + IDLE
        {
            self.person = None;
            self.last = self.last.max(Some(word + IDLE));
            self.owed = Some(word + IDLE + ANSWER);
        }
        if let Some((word, rest)) = self.voice
            && now >= word + IDLE
        {
            self.voice = None;
            self.last = self.last.max(Some(word + rest.max(IDLE)));
        }
    }
}

/// A tool that the voice called and that still runs ([`Floor::tool`]).
pub struct Tool(Weak<Floor>);

impl Drop for Tool {
    fn drop(&mut self) {
        let Some(floor) = self.0.upgrade() else { return };
        let mut state = floor.state.lock();
        state.tools -= 1;
        if state.tools == 0 {
            let now = Instant::now();
            state.last = state.last.max(Some(now));
            state.owed = Some(now + ANSWER);
        }
    }
}

/// Holds what the app wants said until nobody is speaking, for a voice whose provider would start at once. The holder
/// reports who speaks. One thing is let through at a time.
pub struct Floor {
    state: Mutex<FloorState>,
    me: Weak<Floor>,
}

impl Floor {
    pub fn new() -> Arc<Self> {
        Arc::new_cyclic(|me| Self { state: Mutex::default(), me: me.clone() })
    }

    /// The person's words are coming in (true), or their turn is complete (false): the voice then answers them first.
    pub fn person(&self, on: bool) {
        let mut state = self.state.lock();
        let now = Instant::now();
        state.settle(now);
        if !on && state.person.is_none() {
            return;
        }
        state.person = on.then_some(now);
        state.last = Some(now);
        state.owed = (!on).then(|| now + ANSWER);
    }

    /// The voice is speaking (true), or has said all its words (false). `rest`: how long its sound goes on after this,
    /// where only its words are known.
    pub fn voice(&self, on: bool, rest: Duration) {
        let mut state = self.state.lock();
        let now = Instant::now();
        state.settle(now);
        if !on && state.voice.is_none() {
            return;
        }
        state.voice = on.then_some((now, rest));
        state.last = Some(if on { now } else { now + rest });
        state.owed = None;
    }

    /// The voice called a tool, which counts as the voice speaking until this is dropped.
    pub fn tool(&self) -> Tool {
        self.state.lock().tools += 1;
        Tool(self.me.clone())
    }

    /// Runs `deliver` when the floor is free. Answers what it answered, or false when the call ended first.
    pub fn say(&self, deliver: impl FnOnce() -> BoxFuture<bool> + Send + 'static) -> BoxFuture<bool> {
        let (tell, told) = oneshot::channel();
        {
            let mut state = self.state.lock();
            if !state.over {
                state.queue.push_back((Box::new(deliver), tell));
            }
        }
        self.poll();
        Box::pin(async move { told.await.unwrap_or(false) })
    }

    fn poll(&self) {
        let mut state = self.state.lock();
        if state.polling || state.over || state.queue.is_empty() {
            return;
        }
        let now = Instant::now();
        state.settle(now);
        let free = state.person.is_none()
            && state.voice.is_none()
            && state.tools == 0
            && state.owed.is_none_or(|owed| now >= owed)
            && state.last.is_none_or(|last| now >= last + QUIET);
        if free && let Some((deliver, tell)) = state.queue.pop_front() {
            state.owed = Some(now + ANSWER);
            tokio::spawn(async move {
                let _ = tell.send(deliver().await);
            });
            if state.queue.is_empty() {
                return;
            }
        }
        state.polling = true;
        let floor = self.me.clone();
        tokio::spawn(async move {
            tokio::time::sleep(EVERY).await;
            if let Some(floor) = floor.upgrade() {
                floor.state.lock().polling = false;
                floor.poll();
            }
        });
    }

    pub fn end(&self) {
        let mut state = self.state.lock();
        state.over = true;
        state.queue.clear();
    }
}
