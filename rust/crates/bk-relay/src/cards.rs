//! The Live Activity for a Botkin's chats, or for all Botkins' chats: which chats a card shows, what Apple may see of them, and what
//! only the phone may see.
//!
//! Plain functions over the app's state as a JSON document. Follows mobile/link-host/cards.mjs.

use std::{cmp::Ordering, collections::HashMap, sync::LazyLock};

use bk_base::{Json, Map, Value, js, json, json::number};
use bk_team::silent_reply::is_silent;
use regex::Regex;

use crate::text::{self, TEXT, clip_text, coerce, coerce_opt, graphemes};

/// A chat stays on its Botkin's card this long after its turn ends.
pub const CARD_LINGER_MS: f64 = 30.0 * 60_000.0;
/// A turn that says "Working" but that the computer no longer runs and that showed no sign of life for this long has lost its ending.
pub const CARD_HEARTBEAT_MS: f64 = 10.0 * 60_000.0;
/// A card's status line changes at most this often on the Lock Screen.
pub const CARD_STATUS_GAP_MS: i64 = 15_000;
/// The most chats one card shows; the rest are counted in `more`.
pub const CARD_CHATS: usize = 3;
/// The sealed part is kept under this many bytes, so a push stays under Apple's 4 KB.
pub const SEALED_MAX: usize = 2400;
/// The same for the card for all Botkins.
pub const ALL_SEALED_MAX: usize = 2000;
/// The key of the card for all Botkins.
pub const ALL_CARD: &str = "all";
/// What the sealed part of a card is authenticated as.
pub const CARD_AAD: &str = "botkins-card-v1";
/// The longest row title a card carries, in characters as a person counts them.
pub const ROW_TITLE_MAX: usize = 60;
/// Status lines stay short except for an assistant update in the focused layout.
pub const ROW_STATUS_MAX: usize = 48;
const FOCUS_UPDATE_MAX: usize = 140;
/// The longest Botkin's name on a row.
pub const BOT_NAME_MAX: usize = 40;
/// The longest choice that is a button on a card or a notification.
pub const CHOICE_MAX: usize = 40;
/// Apple's limit on a Live Activity push's whole payload.
pub const CARD_PAYLOAD_MAX: usize = 4096;
/// What a push adds around the card's state.
pub const CARD_ENVELOPE: usize = 800;

fn rx(pattern: &str) -> Regex {
    Regex::new(&pattern.replace(r"\s", crate::SPACE)).expect("a valid pattern")
}

/// One line of some Markdown, as plain words, cut to a banner's width and never inside an emoji.
pub fn first_line(value: &str) -> String {
    clip_text(&text::plain_line(value), TEXT)
}

/// The latest sentence of a bot's thinking, at most `max` characters. A sentence still being written gives way to the one before it
/// while it is short, so the line doesn't flicker word by word.
pub fn latest_thought(thinking: &str, max: usize) -> String {
    static FENCE: LazyLock<Regex> = LazyLock::new(|| rx(r"(?s)```.*?(?:```|\z)"));
    static MARKS: LazyLock<Regex> = LazyLock::new(|| rx(r"[*_`~#>]+"));
    static SPACES: LazyLock<Regex> = LazyLock::new(|| rx(r"\s+"));
    static SENTENCE: LazyLock<Regex> = LazyLock::new(|| rx(r#"[^.!?]+(?:[.!?]+["')\]]*|\z)"#));
    static ENDS: LazyLock<Regex> = LazyLock::new(|| rx(r#"[.!?]["')\]]*\z"#));
    let plain = FENCE.replace_all(thinking, " ");
    let plain = MARKS.replace_all(&plain, "");
    let plain = SPACES.replace_all(&plain, " ");
    let plain = js::trim(&plain);
    if plain.is_empty() {
        return String::new();
    }
    let mut parts: Vec<&str> = SENTENCE.find_iter(plain).map(|found| js::trim(found.as_str())).filter(|part| !part.is_empty()).collect();
    if parts.is_empty() {
        parts.push(plain);
    }
    let mut last = parts[parts.len() - 1];
    if !ENDS.is_match(last) && parts.len() > 1 && js::len(last) < 40 {
        last = parts[parts.len() - 2];
    }
    if js::len(last) <= max {
        return last.to_owned();
    }
    let chars = graphemes(last);
    if chars.len() > max {
        let kept: String = chars[chars.len() - (max - 1)..].concat();
        format!("…{}", js::trim_start(&kept))
    } else {
        last.to_owned()
    }
}

/// What kind of work a step is, from its tool's name: run, read, edit, search, web, helper or tool.
pub fn step_kind(name: &str) -> &'static str {
    static KINDS: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
        [
            (r"^(bash|powershell|shell|terminal|run_command|exec|write_bash|write_powershell|read_bash|read_powershell)$", "run"),
            (r"^(view|read|read_file|cat|open_file)$", "read"),
            (r"^(create|write|write_file|create_file|edit|str_replace|str_replace_editor|apply_patch|patch|multi_edit|insert)$", "edit"),
            (r"^(grep|glob|search|search_files|find|rg|ls|list_dir|list_directory)$", "search"),
            (r"^(web_search|search_web|bing_search|google_search|web_fetch|fetch|fetch_url|browse|browser_navigate)$", "web"),
            (r"^(task|subagent|run_subagent|delegate)$", "helper"),
        ]
        .map(|(pattern, kind)| (rx(pattern), kind))
        .to_vec()
    });
    let lower = name.to_lowercase();
    let tool = lower.rfind(['.', '/']).map_or(lower.as_str(), |at| &lower[at + 1..]);
    let tool = tool.split('\n').next_back().unwrap_or(tool);
    KINDS.iter().find(|(pattern, _)| pattern.is_match(tool)).map_or("tool", |(_, kind)| kind)
}

static DANGER: LazyLock<Regex> = LazyLock::new(|| {
    rx(
        r"(?i)(?-u:\b)rm\s+(-[0-9A-Za-z_]*r[0-9A-Za-z_]*f|-[0-9A-Za-z_]*f[0-9A-Za-z_]*r|--recursive\s+--force|--force\s+--recursive)(?-u:\b)|(?-u:\b)drop\s+(table|database|schema)(?-u:\b)|(?-u:\b)truncate\s+table(?-u:\b)|(?-u:\b)push(?-u:\b)[^\n]*(\s-f(?-u:\b)|--force)|(?-u:\b)force[- ]push|(?-u:\b)delete(?-u:\b)|(?-u:\b)format(?-u:\b)|(?-u:\b)mkfs(?-u:\b)|(?-u:\b)dd\s+if=|(?-u:\b)git\s+reset\s+--hard(?-u:\b)|(?-u:\b)git\s+clean\s+-[0-9A-Za-z_]*f",
    )
});

/// Whether a request's command or words look destructive.
pub fn looks_dangerous(request: &Value) -> bool {
    let words: Vec<String> = ["preview", "label", "title"].iter().filter(|key| request.truthy(key)).map(|key| coerce(request.at(key))).collect();
    DANGER.is_match(&words.join("\n"))
}

/// Worker prompts can contain secrets in free text or nested questions. Keep them in the app,
/// where the person can review the whole request with its original device and access checks.
pub(crate) fn private_worker(request: &Value) -> bool {
    request.truthy("worker")
}

/// What a request's buttons are away from the app: "approve", "risky", "question", or "open" (open the app).
pub fn ask_of(request: &Value) -> Option<&'static str> {
    if request.is_null() {
        return None;
    }
    // A request whose words are the whole point is read in the app, never answered from here.
    if request.truthy("dispatch") || request.truthy("review") || request.truthy("group") || private_worker(request) {
        return Some("open");
    }
    if request.text("kind") == Some("permission") {
        return Some(if looks_dangerous(request) { "risky" } else { "approve" });
    }
    if request.text("kind") == Some("question") {
        // A card of several questions is stepped through in the app.
        if request.list("questions").len() > 1 {
            return Some("open");
        }
        let choices = request.list("choices");
        if choices.is_empty() {
            return Some("question");
        }
        let short =
            |choice: &Value| choice.as_str().is_some_and(|text| !js::trim(text).is_empty() && js::len(js::trim(text)) <= CHOICE_MAX && !text.contains('\n'));
        if choices.len() <= 3 && choices.iter().all(short) {
            return Some("question");
        }
    }
    Some("open")
}

/// A request as a card and a notification carry it (sealed): its words, its command, its choices.
pub fn ask_detail(request: &Value) -> Value {
    if private_worker(request) {
        return json!({"id":request.at("id"),"k":"open","t":"Open Botkins to respond."});
    }
    let ask = ask_of(request);
    let kind = request.text("kind");
    let free = kind == Some("question") && (request.truthy("freeform") || request.list("choices").is_empty());
    let mut out = Map::new();
    out.insert("id".into(), request.at("id").clone());
    let open = request.truthy("dispatch") || request.truthy("review") || request.truthy("group");
    out.insert("k".into(), if open { json!("open") } else { request.at("kind").clone() });
    let fallback = if kind == Some("permission") { "Approve" } else { "Question" };
    let title = first_line(&coerce(request.at("title")));
    out.insert("t".into(), clip_text(if title.is_empty() { fallback } else { &title }, 120).into());
    if request.truthy("preview") {
        out.insert("p".into(), clip_text(&first_line(&coerce(request.at("preview"))), 120).into());
    }
    if ask == Some("question") && !request.list("choices").is_empty() {
        out.insert("ch".into(), request.list("choices").iter().map(|choice| Value::from(js::trim(&coerce(choice)))).collect());
    }
    if kind == Some("permission") && request.truthy("remember") && ask == Some("approve") {
        out.insert("rm".into(), true.into());
    }
    if ask == Some("risky") {
        out.insert("x".into(), true.into());
    }
    if ask == Some("question") && free {
        out.insert("free".into(), true.into());
    }
    Value::Object(out)
}

fn own_run(run: &Value) -> bool {
    run.at("scheduleId").is_null() && run.text("trigger") != Some("scheduled") && !run.truthy("panelId")
}

/// How a turn ended, in the app's words, or "Done".
pub fn ended_word(run: &Value) -> &'static str {
    static TIMED_OUT: LazyLock<Regex> =
        LazyLock::new(|| rx(r"(?i)stall|timed? ?out|didn't finish in time|did not finish in time|took too long|no (event|answer|response) for"));
    if run.text("status") == Some("Completed") {
        return "Done";
    }
    let derived = match run.text("status") {
        Some("Stopped") => "stopped",
        Some("Interrupted") => "interrupted",
        _ if TIMED_OUT.is_match(&coerce(run.at("detail"))) => "timed-out",
        _ => "failed",
    };
    let kind = if run.at("ending").is_null() { derived.to_owned() } else { coerce(run.at("ending")) };
    match kind.as_str() {
        "timed-out" => "Timed out",
        "stopped" => "Stopped",
        "interrupted" => "Interrupted",
        _ => "Failed",
    }
}

/// `Number(value) || 0`.
fn count(value: &Value) -> f64 {
    let number = js::to_number(value);
    if number.is_nan() { 0.0 } else { number }
}

/// The newest sign of life of a turn: its start, or a step that started or ended since.
pub fn last_beat(run: &Value) -> f64 {
    let mut beat = count(run.at("time"));
    for step in run.list("steps") {
        beat = beat.max(count(step.at("started"))).max(count(step.at("finished")));
    }
    beat
}

fn has(map: &Value, key: &str) -> bool {
    map.as_object().is_some_and(|map| map.contains_key(key))
}

/// Whether the computer runs a turn in this chat now.
fn live_turn(state: &Value, chat: &Value) -> bool {
    let id = chat.at("id");
    let key = coerce(id);
    has(state.at("streams"), &key) || has(state.at("intents"), &key) || state.at("thinking").at(&key).truthy_value() || state.list("active").contains(id)
}

trait Truthy {
    fn truthy_value(&self) -> bool;
}
impl Truthy for Value {
    fn truthy_value(&self) -> bool {
        bk_base::json::truthy(self)
    }
}

/// One chat on a card: its latest turn, the request it waits on, and how it stands.
#[derive(Clone, Debug)]
pub struct Row<'a> {
    /// The chat.
    pub chat: &'a Value,
    /// Its newest turn of the person's own.
    pub run: Option<&'a Value>,
    /// The request it waits on.
    pub request: Option<&'a Value>,
    /// The place of that request in the list of requests.
    pub asked: usize,
    /// Whether the turn is working.
    pub working: bool,
    /// When the turn ended.
    pub ended: Option<f64>,
    /// When a turn that lost its ending leaves the card.
    pub stale_at: Option<f64>,
}

fn time_of(run: Option<&Value>) -> f64 {
    run.map_or(f64::NAN, |run| if run.has("time") { js::to_number(run.at("time")) } else { f64::NAN })
}

fn compare(a: f64, b: f64) -> Ordering {
    a.partial_cmp(&b).unwrap_or(Ordering::Equal)
}

/// The options of `card_rows` and `bot_card`.
pub struct Look<'a> {
    /// Now, in milliseconds.
    pub now: f64,
    /// How long a chat stays after its turn ends.
    pub linger: f64,
    /// How long a turn may show no sign of life.
    pub heartbeat: f64,
    /// Leaves out chats a device may not see.
    pub visible: &'a dyn Fn(&Value) -> bool,
}

/// A Botkin's chats as its card shows them (every Botkin's when `bot_id` is none), in order: one with an open request first, then
/// working ones (the newest start first), then ended ones (the newest end first).
pub fn card_rows<'a>(state: &'a Value, bot_id: Option<&str>, look: &Look) -> Vec<Row<'a>> {
    rows_for(state, bot_id, look, None)
}

fn rows_for<'a>(state: &'a Value, bot_id: Option<&str>, look: &Look, member: Option<&str>) -> Vec<Row<'a>> {
    let mut latest: HashMap<String, &Value> = HashMap::new();
    for run in state.list("runs") {
        if run.is_null() || !own_run(run) {
            continue;
        }
        let chat = coerce_opt(run.get("chatId"));
        let newer = latest.get(&chat).is_none_or(|before| js::to_number(run.at("time")) > time_of(Some(before)) && run.has("time"));
        if newer {
            latest.insert(chat.clone(), run);
        }
    }
    let requests = state.list("requests");
    let mut rows: Vec<Row> = Vec::new();
    for chat in state.list("chats") {
        if chat.is_null()
            || bot_id.is_some_and(|bot| chat.at("botId") != &Value::from(bot))
            || chat.at("botIds").length_truthy()
            || chat.truthy("temporary")
            || chat.truthy("panelId")
            || !(look.visible)(chat)
        {
            continue;
        }
        let run = latest.get(&coerce_opt(chat.get("id"))).copied();
        let asked = requests
            .iter()
            .position(|request| request.get("chatId") == chat.get("id") && member.is_none_or(|person| bk_team::authorize::member_request(request, person)));
        let request = asked.map(|at| &requests[at]);
        if run.is_none() && request.is_none() {
            continue;
        }
        let marked = run.is_some_and(|run| run.text("status") == Some("Working"));
        // A turn with an open request or a live turn on the computer is alive whatever its clock says.
        let live = request.is_some() || live_turn(state, chat);
        let stale_at = (marked && !live).then(|| run.map_or(0.0, last_beat) + look.heartbeat);
        if stale_at.is_some_and(|at| look.now >= at) {
            continue;
        }
        let ended = run.filter(|_| !marked).and_then(|run| {
            let finished = if run.at("finished").is_null() { run.at("time") } else { run.at("finished") };
            (!run.at("finished").is_null() || run.has("time")).then(|| js::to_number(finished))
        });
        if request.is_none() && !marked && !ended.is_some_and(|ended| look.now - ended < look.linger) {
            continue;
        }
        rows.push(Row { chat, run, request, asked: asked.unwrap_or(0), working: marked, ended, stale_at });
    }
    let rank = |row: &Row| {
        if row.request.is_some() {
            0
        } else if row.working {
            1
        } else {
            2
        }
    };
    rows.sort_by(|a, b| {
        rank(a).cmp(&rank(b)).then_with(|| {
            if a.request.is_some() && b.request.is_some() {
                a.asked.cmp(&b.asked)
            } else if a.working {
                compare(
                    b.run.map_or(0.0, |run| if run.at("time").is_null() { 0.0 } else { js::to_number(run.at("time")) }),
                    a.run.map_or(0.0, |run| if run.at("time").is_null() { 0.0 } else { js::to_number(run.at("time")) }),
                )
            } else {
                compare(b.ended.unwrap_or(0.0), a.ended.unwrap_or(0.0))
            }
        })
    });
    rows
}

/// When the next chat drops off a card, or none when none will. For a timer that looks again then.
pub fn next_expiry(rows: &[Row], linger: f64) -> Option<f64> {
    rows.iter().flat_map(|row| [row.ended.filter(|_| row.request.is_none()).map(|ended| ended + linger), row.stale_at]).flatten().reduce(f64::min)
}

/// A chat's title as a person would recognize it: not empty, and not the placeholder a new chat starts with.
fn named(value: &Value) -> String {
    static UNTITLED: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(new chat|chat)$"));
    let line = first_line(&coerce(value));
    if line.is_empty() || UNTITLED.is_match(&line) { String::new() } else { line }
}

/// A row's title, as the chat list names the chat: the chat's title, else the task's, else its Botkin's name, else "Botkins".
pub fn row_title(chat: &Value, bot_name: &Value, task_title: &str) -> String {
    [named(chat.at("title")), named(&Value::from(task_title)), named(bot_name)].into_iter().find(|title| !title.is_empty()).unwrap_or_else(|| "Botkins".into())
}

/// The title of the task a run works on (its `taskId`, else the task whose chat this is), or "".
pub fn task_title_of(state: &Value, chat: &Value, run: Option<&Value>) -> String {
    let tasks = state.list("tasks");
    if tasks.is_empty() || chat.is_null() {
        return String::new();
    }
    let by_run = run.filter(|run| run.truthy("taskId")).and_then(|run| tasks.iter().find(|task| !task.is_null() && task.at("id") == run.at("taskId")));
    let own = |task: &&Value| {
        (task.truthy("chatId") && task.at("chatId") == chat.at("id")) || (task.truthy("threadChatId") && task.at("threadChatId") == chat.at("id"))
    };
    let task = by_run.or_else(|| tasks.iter().find(own));
    task.and_then(|task| task.text("title")).unwrap_or_default().to_owned()
}

/// The Botkin a bot with no saved look shows: the same character the apps give it.
pub use bk_core::heads::default_look;

fn hidden_step(step: &Value) -> bool {
    static HIDDEN: LazyLock<Regex> = LazyLock::new(|| rx(r"(?i)^(tool_search|tool_get|toolsearch|tool_call)$"));
    HIDDEN.is_match(js::trim(&coerce_opt(step.get("name"))))
}

fn card_steps(run: Option<&Value>) -> Vec<&Value> {
    run.map_or_else(Vec::new, |run| run.list("steps").iter().filter(|step| !hidden_step(step)).collect())
}

fn running(run: Option<&Value>) -> Option<&Value> {
    card_steps(run).into_iter().rev().find(|step| step.text("status") == Some("Running"))
}

fn row_phase(row: &Row, state: &Value, steps: usize) -> &'static str {
    let id = coerce(row.chat.at("id"));
    if row.request.is_some() {
        "needs-you"
    } else if !row.working {
        if row.run.is_some_and(|run| run.text("status") == Some("Completed")) { "done" } else { "failed" }
    } else if state.at("streams").at(&id).truthy_value() || steps > 0 || state.at("intents").at(&id).truthy_value() {
        "working"
    } else {
        "thinking"
    }
}

fn plain_phase(phase: &str) -> &'static str {
    match phase {
        "needs-you" => "Needs you",
        "thinking" => "Thinking",
        "working" => "Working",
        "done" => "Done",
        _ => "Stopped",
    }
}

/// A running step in plain words. A step's own words are kept only when they read as a sentence a bot wrote about it, and only for a
/// command, a helper or another tool; otherwise the kind says it, or the tool's name in words (never its id).
pub fn step_words(step: &Value) -> String {
    static RAW: LazyLock<Regex> = LazyLock::new(|| rx(r"[/\\~`$|&;<>={}\[\]()*@#]|https?:|\s--?[0-9A-Za-z_]|\.[0-9A-Za-z_]{1,6}(?-u:\b)|^[0-9A-Za-z_]+$"));
    static UPPER: LazyLock<Regex> = LazyLock::new(|| rx(r"^\p{Lu}"));
    let kind = step_kind(&coerce_opt(step.get("name")));
    let own = first_line(&coerce_opt(step.get("label")));
    if matches!(kind, "run" | "helper" | "tool") && UPPER.is_match(&own) && !RAW.is_match(&own) {
        return own;
    }
    match kind {
        "run" => return "Running a command".into(),
        "read" => return "Reading files".into(),
        "edit" => return "Editing files".into(),
        "search" => return "Searching files".into(),
        "web" => return "Searching the web".into(),
        "helper" => return "Working with a helper".into(),
        _ => {}
    }
    let name = coerce_opt(step.get("name"));
    let tool = name.split(['.', '/', ':']).flat_map(|part| part.split("__")).filter(|part| !part.is_empty()).last();
    match tool {
        Some(tool) => {
            let spaced = collapse_separators(tool);
            format!("Using {}", js::trim(&spaced).to_lowercase())
        }
        None => "Using a tool".into(),
    }
}

/// `tool.replace(/[_-]+/g, " ")`: a run of separators is one space.
fn collapse_separators(tool: &str) -> String {
    let mut out = String::new();
    let mut in_run = false;
    for c in tool.chars() {
        if matches!(c, '_' | '-') {
            if !in_run {
                out.push(' ');
            }
            in_run = true;
        } else {
            out.push(c);
            in_run = false;
        }
    }
    out
}

fn plan_step(row: &Row) -> String {
    let Some(run) = row.run else { return String::new() };
    if !run.at("todos").is_array() {
        return String::new();
    }
    run.list("todos").iter().find(|todo| todo.text("status") == Some("in_progress")).map_or_else(String::new, |todo| first_line(&coerce(todo.at("title"))))
}

/// What a chat is doing now, in plain words: it waits for the person, a current chat update on the combined card, the running tool,
/// what the computer says the turn is doing, then "Writing…" once the reply streams and "Thinking…" before it.
fn row_label(row: &Row, state: &Value, all: bool, focused: bool) -> String {
    let id = coerce(row.chat.at("id"));
    if let Some(request) = row.request {
        return if request.text("kind") == Some("permission") { "Waiting for approval" } else { "Waiting for your answer" }.into();
    }
    let Some(run) = row.run else { return "Working…".into() };
    if !row.working {
        return ended_word(run).into();
    }
    let plan = plan_step(row);
    if all && (focused || plan.is_empty()) {
        // A committed update is distinct from a draft, a thought and the previous turn's reply.
        let messages = row.chat.list("messages");
        let last = messages.last().unwrap_or_else(|| row.chat.at("last"));
        if last.text("role") == Some("assistant") && last.truthy("interim") && last.at("runId") == run.at("id") {
            let update = first_line(&coerce(last.at("text")));
            if !update.is_empty() && !starts_with_media(&update) && !is_silent(Some(last.at("text"))) {
                return clip_text(&update, if focused { FOCUS_UPDATE_MAX } else { ROW_STATUS_MAX });
            }
        }
    }
    if !plan.is_empty() {
        return clip_text(&plan, ROW_STATUS_MAX);
    }
    if let Some(step) = running(Some(run)) {
        return clip_text(&step_words(step), ROW_STATUS_MAX);
    }
    let intent = first_line(&coerce(state.at("intents").at(&id)));
    if !intent.is_empty() {
        return clip_text(&intent, ROW_STATUS_MAX);
    }
    if state.at("streams").at(&id).truthy_value() {
        return "Writing…".into();
    }
    if live_turn(state, row.chat) || state.at("thinking").at(&id).truthy_value() { "Thinking…" } else { "Working…" }.into()
}

fn starts_with_media(line: &str) -> bool {
    line.get(..6).is_some_and(|head| head.eq_ignore_ascii_case("MEDIA:"))
}

/// The newest message of the turn that is the reply (not text written on the way).
fn default_reply(chat: &Value, run: &Value) -> Option<String> {
    chat.list("messages")
        .iter()
        .rev()
        .find(|message| {
            message.at("runId") == run.at("id")
                && message.text("role") == Some("assistant")
                && !message.truthy("interim")
                && !is_silent(Some(message.at("text")))
        })
        .map(|message| coerce(message.at("text")))
}

/// Each pass shortens every row's words a step further: title, Botkin's name, status, request.
const SHORTER: [(usize, usize, usize, usize); 3] = [(30, 24, 30, 60), (20, 16, 20, 40), (12, 10, 12, 24)];

fn size(value: &Value) -> usize {
    js::stringify(value).len()
}

fn rows_of(detail: &mut Value) -> &mut Vec<Value> {
    detail.as_object_mut().and_then(|map| map.get_mut("c")).and_then(Value::as_array_mut).expect("a card's detail has rows")
}

fn set_clip(row: &mut Value, key: &str, max: usize) {
    if let Some(Value::String(text)) = row.as_object_mut().and_then(|map| map.get_mut(key)) {
        *text = clip_text(text, max);
    }
}

/// The sealed part, trimmed to fit `max` bytes: thinking goes first, then steps, then the reply, then words get shorter. The title and
/// the Botkin's name are what a row is read by: they are shortened, never dropped. None when even the shortest words don't fit.
fn fit(detail: Value, max: usize) -> Option<Value> {
    if size(&detail) <= max {
        return Some(detail);
    }
    let mut next = detail;
    for field in ["th", "s", "r"] {
        for row in rows_of(&mut next) {
            row.as_object_mut().and_then(|map| map.shift_remove(field));
        }
        if size(&next) <= max {
            return Some(next);
        }
    }
    for (title, bot, label, ask) in SHORTER {
        for row in rows_of(&mut next) {
            set_clip(row, "t", title);
            if row.truthy("b") {
                set_clip(row, "b", bot);
            }
            set_clip(row, "l", label);
            if row.truthy("m") {
                set_clip(row, "m", ask);
            }
            if let Some(Value::Object(q)) = row.as_object_mut().and_then(|map| map.get_mut("q")) {
                if let Some(Value::String(t)) = q.get_mut("t") {
                    *t = clip_text(t, ask);
                }
                if q.get("p").is_some_and(bk_base::json::truthy)
                    && let Some(Value::String(p)) = q.get_mut("p")
                {
                    *p = clip_text(p, ask);
                }
            }
        }
        if size(&next) <= max {
            return Some(next);
        }
    }
    // A choice is the answer its button sends, word for word: it is never cut. When the words don't fit, the choices go and the
    // request opens the app to be answered there.
    for row in rows_of(&mut next) {
        if let Some(Value::Object(q)) = row.as_object_mut().and_then(|map| map.get_mut("q"))
            && q.contains_key("ch")
        {
            q.shift_remove("ch");
            q.shift_remove("free");
            q.insert("k".into(), "open".into());
        }
    }
    if size(&next) <= max {
        return Some(next);
    }
    for row in rows_of(&mut next) {
        row.as_object_mut().and_then(|map| map.shift_remove("m"));
    }
    (size(&next) <= max).then_some(next)
}

/// A Botkin's card now.
#[derive(Clone, Debug, PartialEq)]
pub struct Card {
    /// What the card shows, as Apple may see it: phases, counts, times and the provider.
    pub state: Value,
    /// What only the phone may see, sealed before it is sent (none with previews off).
    pub detail: Option<Value>,
    /// 100 when a chat needs the person, 50 while one works, 10 when all ended.
    pub relevance: i64,
    /// When the next ended chat drops off.
    pub expires: Option<f64>,
    /// Each row's whole title before any cut to fit (never sent), for [`card_marks`].
    titles: Vec<(String, String)>,
    /// A new request may replace another in the same chat without changing its phase.
    worker_requests: Vec<String>,
}

/// What a card is made with.
pub struct Make<'a> {
    /// Whether the phone shows what was written.
    pub previews: bool,
    /// Now, in milliseconds.
    pub now: f64,
    /// How long a chat stays after its turn ends.
    pub linger: f64,
    /// How long a turn may show no sign of life.
    pub heartbeat: f64,
    /// Leaves out chats a device may not see.
    pub visible: &'a dyn Fn(&Value) -> bool,
    /// Finds a turn's reply.
    pub reply: &'a dyn Fn(&Value, &Value) -> Option<String>,
    /// A Botkin's saved look.
    pub look: &'a dyn Fn(&Value) -> Option<Value>,
}

impl<'a> Make<'a> {
    /// The usual choices, at `now`.
    pub fn new(now: f64, previews: bool, visible: &'a dyn Fn(&Value) -> bool, look: &'a dyn Fn(&Value) -> Option<Value>) -> Self {
        Self { previews, now, linger: CARD_LINGER_MS, heartbeat: CARD_HEARTBEAT_MS, visible, reply: &default_reply, look }
    }
}

struct Draw<'a, 'b> {
    state: &'a Value,
    rows: &'b [Row<'a>],
    all: bool,
    bot_id: Option<&'b str>,
    previews: Option<bool>,
    make: &'b Make<'b>,
}

impl Draw<'_, '_> {
    fn bot_of(&self, row: &Row) -> Value {
        let wanted = if self.all { row.chat.at("botId").clone() } else { self.bot_id.map_or(Value::Null, Value::from) };
        self.state.list("bots").iter().find(|bot| bot.at("id") == &wanted).cloned().unwrap_or(Value::Null)
    }

    fn model_of(&self, row: &Row) -> Value {
        for model in [row.chat.at("model"), self.bot_of(row).at("model"), self.state.at("settings").at("model")] {
            if !model.is_null() {
                return model.clone();
            }
        }
        Value::Null
    }

    /// One card's state and sealed part with `shown` as its rows, or none when they don't fit the push.
    fn draw(&self, shown: &[Row], name_max: usize) -> Option<Card> {
        let (state, make, all) = (self.state, self.make, self.all);
        let single = shown.len() == 1;
        let secs = |ms: f64| (ms / 1000.0).floor();
        let mut chats: Vec<Value> = Vec::new();
        for row in shown {
            let steps = if row.run.is_some_and(|run| run.truthy("steps")) {
                card_steps(row.run).len()
            } else {
                count(row.run.map_or(&Value::Null, |run| run.at("stepCount"))) as usize
            };
            let phase = row_phase(row, state, steps);
            let model = self.model_of(row);
            let ask = ask_of(row.request.unwrap_or(&Value::Null));
            let bot = self.bot_of(row);
            let bot_name = if all { named(bot.at("name")) } else { String::new() };
            let face = all.then(|| {
                let look = (make.look)(row.chat.at("botId"));
                look.filter(|look| look.truthy("head")).unwrap_or_else(|| default_look(row.chat.at("botId")))
            });
            let mut out = Map::new();
            out.insert("id".into(), row.chat.at("id").clone());
            out.insert("phase".into(), phase.into());
            out.insert("steps".into(), steps.into());
            let started = secs(row.run.map_or(make.now, |run| if run.at("time").is_null() { make.now } else { js::to_number(run.at("time")) }));
            out.insert("startedAt".into(), number(started));
            if let (Some(ended), Some(run)) = (row.ended, row.run) {
                out.insert("finishedAt".into(), number(secs(count_nan(run.at("time"))).max(secs(ended))));
            }
            if let Some(provider) = model.text("provider").filter(|provider| !provider.is_empty()) {
                out.insert("provider".into(), provider.into());
            }
            if let Some(ask) = ask {
                out.insert("ask".into(), ask.into());
            }
            if all {
                out.insert("bot".into(), row.chat.at("botId").clone());
            }
            if !bot_name.is_empty() {
                out.insert("name".into(), clip_text(&bot_name, name_max).into());
            }
            if let Some(face) = face.filter(|face| face.truthy("head")) {
                out.insert("head".into(), face.at("head").clone());
                out.insert("palette".into(), if face.truthy("palette") { face.at("palette").clone() } else { "original".into() });
                out.insert("eyes".into(), if face.truthy("eyes") { face.at("eyes").clone() } else { "oval".into() });
                if face.list("colors").len() == 4 {
                    out.insert("colors".into(), face.at("colors").clone());
                }
            }
            chats.push(Value::Object(out));
        }
        let first = &chats[0];
        let first_phase = first.text("phase").unwrap_or_default().to_owned();
        let writing = first_phase == "working" && state.at("streams").at(&coerce(first.at("id"))).truthy_value();
        // The header counts every row, the ones `more` hides too, so its words and "+N more" agree.
        let busy: Vec<&Row> = self.rows.iter().filter(|row| row.working && row.request.is_none()).collect();
        let stopped = if all {
            self.rows.iter().filter(|row| !row.working && row.request.is_none() && row.run.is_some_and(|run| run.text("status") != Some("Completed"))).count()
        } else {
            0
        };
        let focused = all && busy.len() == 1 && first_phase != "needs-you";
        let mut plain = Map::new();
        plain.insert("v".into(), 1.into());
        plain.insert("phase".into(), first_phase.as_str().into());
        plain.insert("label".into(), if writing { "Writing" } else { plain_phase(&first_phase) }.into());
        plain.insert("steps".into(), first.at("steps").clone());
        plain.insert("startedAt".into(), first.at("startedAt").clone());
        if first.has("finishedAt") {
            plain.insert("finishedAt".into(), first.at("finishedAt").clone());
        }
        plain.insert("chats".into(), Value::Array(chats.clone()));
        plain.insert("more".into(), (self.rows.len() - shown.len()).into());
        plain.insert("working".into(), busy.len().into());
        plain.insert("asking".into(), self.rows.iter().filter(|row| row.request.is_some()).count().into());
        let mut bots: Vec<&Value> = Vec::new();
        for row in &busy {
            if !bots.contains(&row.chat.at("botId")) {
                bots.push(row.chat.at("botId"));
            }
        }
        plain.insert("botkins".into(), bots.len().into());
        if stopped > 0 {
            plain.insert("stopped".into(), stopped.into());
        }
        if all && self.previews == Some(false) {
            plain.insert("previewsOff".into(), true.into());
        }
        let plain = Value::Object(plain);
        let mut detail = None;
        let mut titles = Vec::new();
        if self.previews == Some(true) {
            // What is left of Apple's 4 KB for the sealed part once the plain state and the push around it are counted.
            let room = ((CARD_PAYLOAD_MAX as i64 - CARD_ENVELOPE as i64 - size(&plain) as i64 - 12).div_euclid(4)) * 3 - 28;
            let mut rows = Vec::new();
            for row in shown {
                let model = self.model_of(row);
                let bot = self.bot_of(row);
                let title = row_title(row.chat, bot.at("name"), &task_title_of(state, row.chat, row.run));
                let mut out = Map::new();
                out.insert("id".into(), row.chat.at("id").clone());
                out.insert("t".into(), clip_text(&title, ROW_TITLE_MAX).into());
                out.insert("l".into(), row_label(row, state, all, focused).into());
                if all && !named(bot.at("name")).is_empty() {
                    out.insert("b".into(), clip_text(&named(bot.at("name")), BOT_NAME_MAX).into());
                }
                if let Some(model) = model.text("model").filter(|model| !model.is_empty()) {
                    out.insert("m".into(), clip_text(model, 60).into());
                }
                let show_run = !row.request.is_some_and(private_worker);
                if show_run
                    && single
                    && let Some(run) = row.run
                {
                    let steps: Vec<Value> = card_steps(Some(run))
                        .iter()
                        .rev()
                        .take(3)
                        .rev()
                        .map(|step| {
                            let label = first_line(&coerce(if step.truthy("label") { step.at("label") } else { step.at("name") }));
                            let label = clip_text(&label, 60);
                            let mut one = Map::new();
                            one.insert("k".into(), step_kind(&coerce_opt(step.get("name"))).into());
                            one.insert("l".into(), if label.is_empty() { "Step" } else { label.as_str() }.into());
                            let status = coerce_opt(step.get("status"));
                            let done = if status == "Running" {
                                0
                            } else if fail_or_error(&status) {
                                2
                            } else {
                                1
                            };
                            one.insert("d".into(), done.into());
                            if step.truthy("started") {
                                one.insert("at".into(), number(secs(js::to_number(step.at("started")))));
                            }
                            Value::Object(one)
                        })
                        .collect();
                    if !steps.is_empty() {
                        out.insert("s".into(), Value::Array(steps));
                    }
                    if row.working && row.request.is_none() {
                        let thought = latest_thought(&coerce(state.at("thinking").at(&coerce(row.chat.at("id")))), 140);
                        if !thought.is_empty() {
                            out.insert("th".into(), thought.into());
                        }
                    }
                    if !row.working {
                        let said = first_line(&(make.reply)(row.chat, run).unwrap_or_default());
                        if !said.is_empty() {
                            out.insert("r".into(), clip_text(&said, 140).into());
                        }
                    }
                }
                // The card for all Botkins says how each ended chat ended, in the reply's first line.
                if show_run
                    && all
                    && !single
                    && let (Some(run), false) = (row.run, row.working)
                {
                    let said = first_line(&(make.reply)(row.chat, run).unwrap_or_default());
                    if !said.is_empty() {
                        out.insert("r".into(), clip_text(&said, 100).into());
                    }
                }
                if let Some(request) = row.request {
                    out.insert("q".into(), ask_detail(request));
                }
                titles.push((coerce(row.chat.at("id")), title));
                rows.push(Value::Object(out));
            }
            let max = (if all { ALL_SEALED_MAX } else { SEALED_MAX }) as i64;
            let fitted = fit(json!({ "c": rows }), usize::try_from(max.min(room)).unwrap_or(0));
            // Even the shortest words of these rows don't fit: the card shows one row fewer.
            detail = Some(fitted?);
        }
        let phases: Vec<&str> = chats.iter().filter_map(|chat| chat.text("phase")).collect();
        let relevance = if phases.contains(&"needs-you") {
            100
        } else if phases.iter().any(|phase| matches!(*phase, "working" | "thinking")) {
            50
        } else {
            10
        };
        let worker_requests = shown
            .iter()
            .filter_map(|row| row.request)
            .filter(|request| request.truthy("worker"))
            .filter_map(|request| request.text("id").map(str::to_owned))
            .collect();
        Some(Card { state: plain, detail, relevance, expires: next_expiry(self.rows, make.linger), titles, worker_requests })
    }
}

fn count_nan(value: &Value) -> f64 {
    if value.is_null() { f64::NAN } else { js::to_number(value) }
}

fn fail_or_error(status: &str) -> bool {
    let lower = status.to_lowercase();
    lower.contains("fail") || lower.contains("error")
}

/// A Botkin's card now (the card for all Botkins when `bot_id` is none), or none when it has no chat to show (then it ends).
pub fn bot_card(state: &Value, bot_id: Option<&str>, make: &Make) -> Option<Card> {
    bot_card_for(state, bot_id, make, None)
}

pub(crate) fn bot_card_for(state: &Value, bot_id: Option<&str>, make: &Make, member: Option<&str>) -> Option<Card> {
    let rows = rows_for(state, bot_id, &Look { now: make.now, linger: make.linger, heartbeat: make.heartbeat, visible: make.visible }, member);
    if rows.is_empty() {
        return None;
    }
    let all = bot_id.is_none();
    let mut limits = vec![BOT_NAME_MAX];
    if all {
        limits.extend(SHORTER.iter().map(|pass| pass.1));
    }
    let mut count = CARD_CHATS.min(rows.len());
    loop {
        let draw = Draw { state, rows: &rows, all, bot_id, previews: Some(make.previews), make };
        let card = limits.iter().find_map(|name_max| draw.draw(&rows[..count], *name_max));
        if card.is_some() || count == 1 {
            return card.or_else(|| Draw { previews: None, ..draw }.draw(&rows[..1], BOT_NAME_MAX));
        }
        count -= 1;
    }
}

/// A card's changes that go at once, past the throttle: which chats it shows, each one's phase (a request, an end; thinking and
/// working count as one), how many more, and each row's title. Anything else, such as the status line, waits its turn.
pub fn card_marks(card: &Card) -> String {
    let titles: HashMap<&str, String> = card
        .detail
        .as_ref()
        .map(|detail| {
            detail
                .list("c")
                .iter()
                .map(|row| {
                    let id = row.text("id").unwrap_or_default();
                    let whole = card.titles.iter().find(|(known, _)| known == id).map(|(_, title)| title.clone());
                    (id, whole.unwrap_or_else(|| coerce(row.at("t"))))
                })
                .collect()
        })
        .unwrap_or_default();
    let marks: Vec<String> = card
        .state
        .list("chats")
        .iter()
        .map(|chat| {
            let phase = chat.text("phase").unwrap_or_default();
            let id = coerce(chat.at("id"));
            let title = titles.get(id.as_str()).map(|title| format!(":{title}")).unwrap_or_default();
            format!("{id}:{}{title}", if phase == "thinking" { "working" } else { phase })
        })
        .collect();
    let more = if card.state.at("more").is_null() { "0".to_owned() } else { coerce(card.state.at("more")) };
    let mut marks = format!("{}+{more}", marks.join(","));
    if !card.worker_requests.is_empty() {
        marks.push_str(&js::stringify(&json!(card.worker_requests)));
    }
    marks
}

/// Whether every chat on a card has ended (the card says done, and stays a while).
pub fn card_over(state: &Value) -> bool {
    !state.is_null() && state.list("chats").iter().all(|chat| matches!(chat.text("phase"), Some("done" | "failed")))
}

/// How long `detail` is once sealed and in base64: a 12-byte nonce and a 16-byte tag around it.
pub fn sealed_length(detail: &Value) -> usize {
    (js::stringify(detail).len() + 28).div_ceil(3) * 4
}

trait Length {
    fn length_truthy(&self) -> bool;
}
impl Length for Value {
    fn length_truthy(&self) -> bool {
        match self {
            Value::Array(items) => !items.is_empty(),
            Value::String(text) => !text.is_empty(),
            _ => false,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_requests_advance_in_place_without_showing_an_unrelated_members_card() {
        let make = Make::new(1000.0, true, &|_| true, &|_| None);
        let request = |id: &str, member: &str| {
            json!({"id":id, "chatId":"c", "kind":"question",
            "title":"Which one?", "worker":{"jobId":id}, "askedBy":{"memberId":member}})
        };
        let mut state = json!({
            "chats":[{"id":"c","title":"Work","botId":"lead"}],
            "bots":[{"id":"lead","name":"Pip"}],
            "requests":[request("hidden","b"), request("one","a"),request("two","a")]
        });
        let card = |state: &Value| bot_card_for(state, None, &make, Some("a"));
        let first = card(&state).unwrap();
        let id = |card: &Card| card.detail.as_ref().unwrap()["c"][0]["q"]["id"].clone();
        assert_eq!(id(&first), "one");
        state["requests"].as_array_mut().unwrap().remove(1);
        let second = card(&state).unwrap();
        assert_eq!(id(&second), "two");
        assert_ne!(card_marks(&first), card_marks(&second), "the stale answer button must not wait for the status timer");
        state["requests"].as_array_mut().unwrap().remove(1);
        assert!(card(&state).is_none());
        assert!(bot_card_for(&state, None, &make, Some("b")).is_some());
    }
}
