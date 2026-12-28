//! The list of subagents and teammate workers the apps show ("child-work-v1"), and one of them in
//! full for its Open view.
//!
//! Follows the second half of child-work.mjs. Nothing is kept for it: a child is the `agents` entry
//! of a run, a teammate's steps are its `teamwork` ask, and a bot called into a turn is one of its
//! `calls`. Recent jobs expire from the list. Delegated threads keep their latest job.

use std::{
    cell::OnceCell,
    collections::{BTreeMap, HashMap, HashSet},
    sync::Arc,
};

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{BACKGROUND_JOBS, Workspace, people::Sender};
use bk_models::model_ids::{Known, canonical_model_id};
use bk_state::{Chat, Docs, Run, State, Step};
use bk_talk::activity::delegated_ids;
use parking_lot::Mutex;

use crate::{Hub, text::clip};

/// How long a finished child stays in the list, and how many finished ones it keeps at most.
pub const CHILD_WORK_KEEP_MS: i64 = 24 * 60 * 60 * 1000;
pub const CHILD_WORK_KEEP: usize = 40;
/// How much of a worker's thinking is kept, in all.
const CHILD_REASONING_CAP: usize = 8000;

fn row_status(status: Option<&str>) -> &'static str {
    match status {
        Some("Done") => "done",
        Some("Failed") | Some("Interrupted") => "failed",
        Some("Stopped") => "stopped",
        _ => "running",
    }
}

fn call_status(status: Option<&str>) -> Option<&'static str> {
    match status {
        Some("running") => Some("running"),
        Some("done") => Some("done"),
        Some("failed") => Some("failed"),
        Some("stopped") => Some("stopped"),
        _ => None,
    }
}

/// The word every app knows for a state. Three of them came later ("review": its bot is done and a bot reviews it;
/// "queued": it waits for its bot; "held": it waits for another task), and a row says those in `state` as well. An older
/// app must never read one of them as work under way.
fn known_word(state: &'static str) -> &'static str {
    match state {
        "review" => "done",
        "queued" | "held" => "stopped",
        state => state,
    }
}

fn gate_words(reason: &str) -> Option<&'static str> {
    Some(match reason {
        "bring_in" => "Ready to bring in",
        "merged" => "Waiting for merge confirmation",
        "setup" => "Worktree setup needs approval",
        "work" => "Assigned to you",
        "verdict" => "Checks need your verdict",
        "review" => "Ready for your review",
        "person_approval" => "Waiting for your approval",
        _ => return None,
    })
}

/// Returns `(reason, text)` when `task` waits on a person at a gate or human review.
fn person_gate(task: &Value) -> Option<(String, String)> {
    let gate = task.at("gate");
    if (gate.truthy("waitingOn") || gate.at("waitingOn").is_array())
        && let Some(waiting) = gate.at("waitingOn").as_array()
    {
        let kind = gate.text("kind");
        let review = matches!(kind, Some("reviewers_all") | Some("reviewers_any"));
        let waits = waiting.iter().any(|actor| {
            if actor.text("kind") != Some("person") {
                return false;
            }
            if review {
                let key = format!("person:{}", actor.text("id").unwrap_or("undefined"));
                if task.at("reviewDecisions").at(&key).text("decision") == Some("approved") {
                    return false;
                }
            }
            true
        });
        if waits {
            let reason = ["reason", "kind"].iter().find_map(|key| gate.filled(key)).unwrap_or("review").to_owned();
            let text = match gate_words(&reason) {
                Some(words) => words,
                None if kind == Some("person_approval") => "Waiting for your approval",
                None => "Waiting on you",
            };
            return Some((reason, text.to_owned()));
        }
    }
    if !task.truthy("gate") && task.text("status") == Some("review") && !task.truthy("reviewerBotId") && task.text("review") != Some("auto") {
        return Some(("review".into(), "Ready for your review".into()));
    }
    if task.at("assignee").text("kind") == Some("person") && matches!(task.text("status"), Some("ready") | Some("working")) {
        return Some(("work".into(), "Assigned to you".into()));
    }
    None
}

/// The person stopped the task's turn: Working in the board's grace period, Blocked "Stopped" after it.
pub fn task_stopped(task: &Value) -> bool {
    (task.text("status") == Some("working") && !task.at("stoppedAt").is_null())
        || (task.text("status") == Some("blocked") && task.text("problem") == Some("Stopped"))
}

/// A step as the list shows it.
fn step_view(step: &Step, scrub: &dyn Fn(&str) -> String) -> Map {
    let clean = |text: &str| if text.is_empty() { String::new() } else { scrub(text) };
    let mut view = Map::new();
    view.insert("id".into(), step.id.as_str().into());
    if let Some(name) = step.name.as_deref().filter(|name| !name.is_empty())
        && let Some(name) = clip(Some(&clean(name)), 80)
    {
        view.insert("name".into(), name.into());
    }
    if let Some(source) = step.extra.filled("source")
        && let Some(source) = clip(Some(&clean(source)), 80)
    {
        view.insert("source".into(), source.into());
    }
    let label = step.label.as_deref().or(step.name.as_deref()).map(clean);
    view.insert("label".into(), clip(label.as_deref(), 200).unwrap_or_else(|| "Step".into()).into());
    if let Some(status) = &step.status {
        view.insert("status".into(), status.as_str().into());
    }
    if let Some(started) = step.started.filter(|started| *started != 0) {
        view.insert("started".into(), started.into());
    }
    if let Some(finished) = step.finished.filter(|finished| *finished != 0) {
        view.insert("finished".into(), finished.into());
    }
    if has_more(step) {
        view.insert("more".into(), true.into());
    }
    view
}

/// Whether opening the step shows what its tool was given or gave.
fn has_more(step: &Step) -> bool {
    step.extra.truthy("more") || [&step.input, &step.output].into_iter().flatten().any(|text| !text.is_empty())
}

fn insert_some(row: &mut Map, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        row.insert(key.into(), value.into());
    }
}

fn worker_model(model: &Map) -> Option<String> {
    let id = model.filled("model")?;
    let provider = model.filled("provider").map(|provider| format!("{provider}/")).unwrap_or_default();
    Some(format!("{provider}{}", canonical_model_id(id, Known::default())))
}

fn truthy_i64(value: Option<i64>) -> Option<i64> {
    value.filter(|value| *value != 0)
}

/// Whether a run of a Main chat belongs to the fork that is open.
fn on_open_fork(chat: Option<&Chat>, run: &Run) -> bool {
    match chat {
        Some(chat) if chat.is_main() => run.extra.at("forkId") == chat.extra.at("activeFork"),
        _ => true,
    }
}

/// What a row says of a run's steps, by run: all of them, without what the tools were given and gave.
///
/// The steps of a turn that is over stay on disk, and the list is made again with every change of
/// any run while everyone else waits for the state. So a run's steps are read once, and again only
/// when one of them changed.
#[derive(Default)]
pub struct Glances(Mutex<HashMap<String, Glance>>);

struct Glance {
    /// Of the run's steps when they were read.
    version: u64,
    steps: Arc<Vec<Step>>,
}

impl Glances {
    fn has(&self, run: &Run) -> bool {
        self.0.lock().get(&run.id).is_some_and(|held| held.version == run.steps.version())
    }

    fn of(&self, run: &Run) -> Arc<Vec<Step>> {
        let version = run.steps.version();
        if let Some(held) = self.0.lock().get(&run.id).filter(|held| held.version == version) {
            return held.steps.clone();
        }
        // The pages that are read for it are not kept.
        let steps: Arc<Vec<Step>> = Arc::new(run.steps.scan_from(0).map(|(_, step)| glance(&step)).collect());
        // One that couldn't be read is an empty one: it is looked for again the next time.
        if steps.iter().all(|step| !step.id.is_empty()) {
            self.0.lock().insert(run.id.clone(), Glance { version, steps: steps.clone() });
        }
        steps
    }

    /// Forgets the runs that are not listed any more.
    fn keep(&self, listed: &HashSet<String>) {
        self.0.lock().retain(|run, _| listed.contains(run));
    }
}

/// A step as [`step_view`] shows it, with the names it is found by.
fn glance(step: &Step) -> Step {
    let mut extra = Map::new();
    for key in ["agentId", "botId", "source"] {
        if let Some(value) = step.extra.get(key) {
            extra.insert(key.into(), value.clone());
        }
    }
    if has_more(step) {
        extra.insert("more".into(), true.into());
    }
    Step {
        id: step.id.clone(),
        name: step.name.clone(),
        label: step.label.clone(),
        status: step.status.clone(),
        started: step.started,
        finished: step.finished,
        extra,
        ..Step::default()
    }
}

/// A row of the list, as far as it takes to know whether and where it is listed. Most turns of a
/// large workspace aren't: the texts of a row, and the steps on disk, are for the ones that are.
struct Line<'a> {
    /// "running", "waiting" (on the person), "review", "queued", "held", "done", "failed" or "stopped".
    status: &'static str,
    started: Option<i64>,
    finished: Option<i64>,
    fill: Box<dyn FnOnce() -> Value + 'a>,
}

impl Line<'_> {
    /// It works, or waits for the person.
    fn is_live(&self) -> bool {
        matches!(self.status, "running" | "waiting")
    }

    /// It isn't over: it stays in the list however long ago it began.
    fn is_open(&self) -> bool {
        self.is_live() || matches!(self.status, "review" | "queued" | "held")
    }

    fn fill(self) -> Value {
        (self.fill)()
    }
}

/// Keeping the turn alone preserves its identity, but its next speaker can replace the intent before a row is filled.
struct TurnView {
    turn: Arc<bk_core::Turn>,
    speaker: Option<String>,
    intent: String,
    live: bool,
}

impl TurnView {
    fn take(turn: Arc<bk_core::Turn>) -> Arc<Self> {
        let (speaker, intent, live) = {
            let held = turn.state();
            (held.live.speaker.clone(), held.intent.clone(), !held.stopped && !held.ended)
        };
        Arc::new(Self { turn, speaker, intent, live })
    }
}

struct Context<'a> {
    hub: &'a Hub,
    ws: &'a Workspace,
    state: &'a State,
    scrub: &'a dyn Fn(&str) -> String,
    chats: HashMap<&'a str, &'a Chat>,
    runs: OnceCell<Runs<'a>>,
    /// The turns that ran when `state` was taken, by chat, for rows that are made after it was let go. Without them a
    /// turn that ends meanwhile would be gone for a state that still has it at work.
    turns: Option<HashMap<String, Arc<TurnView>>>,
    /// The runs whose steps a row was made of.
    glanced: Mutex<HashSet<String>>,
    /// Where the runs go whose steps aren't read yet, when only they are wanted and not the rows.
    unread: Option<Mutex<Vec<Run>>>,
}

/// The runs by id, and the newest of each chat: a workspace has thousands, and hundreds of tasks ask for theirs.
#[derive(Default)]
struct Runs<'a> {
    by_id: HashMap<&'a str, &'a Run>,
    newest: HashMap<&'a str, &'a Run>,
    /// The turns that worked on each task.
    of_task: HashMap<&'a str, Vec<&'a Run>>,
}

impl<'a> Context<'a> {
    fn new(hub: &'a Hub, ws: &'a Workspace, state: &'a State, scrub: &'a dyn Fn(&str) -> String) -> Self {
        let mut chats = HashMap::new();
        for chat in state.chats() {
            chats.entry(chat.id.as_str()).or_insert(chat);
        }
        Self { hub, ws, state, scrub, chats, runs: OnceCell::new(), turns: None, glanced: Mutex::default(), unread: None }
    }

    fn runs(&self) -> &Runs<'a> {
        self.runs.get_or_init(|| {
            let mut runs = Runs::default();
            for run in self.state.runs() {
                runs.by_id.entry(&run.id).or_insert(run);
                runs.newest.entry(&run.chat_id).or_insert(run);
                if let Some(task) = run.task_id.as_deref().or_else(|| run.extra.filled("chatTaskId")) {
                    runs.of_task.entry(task).or_default().push(run);
                }
            }
            runs
        })
    }

    fn steps(&self, run: &Run) -> Arc<Vec<Step>> {
        if let Some(unread) = &self.unread {
            if !self.hub.glances.has(run) {
                unread.lock().push(Run { id: run.id.clone(), steps: run.steps.clone(), ..Run::default() });
            }
            return Arc::default();
        }
        self.glanced.lock().insert(run.id.clone());
        self.hub.glances.of(run)
    }

    fn chat(&self, id: &str) -> Option<&'a Chat> {
        self.chats.get(id).copied()
    }

    fn scrubbed(&self, text: &str) -> String {
        if text.is_empty() { String::new() } else { (self.scrub)(text) }
    }

    fn opened(&self, turn: &Arc<bk_core::Turn>) -> Vec<Value> {
        self.ws.asks.of_turn(turn)
    }

    /// A helper needs only the identity of its parent. Don't lock the turn for every helper in a held list.
    fn active_here(&self, run: &Run) -> bool {
        match &self.turns {
            Some(turns) => turns.get(&run.chat_id).is_some_and(|view| view.turn.run_id == run.id),
            None => self.ws.active.get(&run.chat_id).is_some_and(|turn| turn.run_id == run.id),
        }
    }

    fn active_turn(&self, chat: &str) -> Option<Arc<TurnView>> {
        match &self.turns {
            Some(turns) => turns.get(chat).cloned(),
            None => self.ws.active.get(chat).map(TurnView::take),
        }
    }

    fn turn_of(&self, run: &Run) -> Option<Arc<TurnView>> {
        self.active_turn(&run.chat_id).filter(|view| view.turn.run_id == run.id)
    }
}

/// A task handed to another bot, and the last turn that worked on it.
fn last_task_run<'a>(cx: &Context<'a>, task: &Value) -> Option<&'a Run> {
    if task.text("status") == Some("later") {
        return None;
    }
    let by_id = task.filled("runId").and_then(|id| cx.runs().by_id.get(id).copied());
    let in_chat = |key: &str| task.filled(key).and_then(|chat| cx.runs().newest.get(chat).copied());
    by_id.or_else(|| in_chat("chatId")).or_else(|| in_chat("threadChatId"))
}

/// A task chat can be reused for an unrelated turn. Only the linked turn can be stopped from the handoff.
fn active_handoff_run<'a>(cx: &Context<'a>, task: &Value) -> Option<&'a Run> {
    let chat = task.filled("chatId")?;
    let view = cx.active_turn(chat)?;
    let run = cx.state.run(&view.turn.run_id)?;
    if !view.live || run.status != "Working" {
        return None;
    }
    if run.chat_id != chat || task.filled("runId").is_some_and(|id| id != run.id) {
        return None;
    }
    let id = task.text("id");
    (run.task_id.as_deref() == id || run.extra.text("chatTaskId") == id).then_some(run)
}

/// A bot's steps in a group's turn while this call ran: a mention can call the same bot again.
fn call_steps<'a>(steps: impl Iterator<Item = &'a Step>, call: &Value) -> Vec<&'a Step> {
    let (bot, started, finished) = (call.text("botId"), call.number("started"), call.number("finished"));
    let outside = |step: &Step| {
        let at = step.started.map(|at| at as f64);
        matches!((at, started), (Some(at), Some(started)) if at < started) || matches!((at, finished), (Some(at), Some(finished)) if at > finished)
    };
    steps.filter(|step| step.extra.text("botId") == bot && !step.extra.truthy("agentId") && !outside(step)).collect()
}

fn call_row<'a>(cx: &'a Context<'_>, run: &'a Run, call: &'a Value) -> Line<'a> {
    let active = if call.text("status") == Some("running") { cx.turn_of(run) } else { None };
    let live = active.is_some();
    let call_bot = call.text("botId");
    let speaker = active.filter(|view| view.speaker.as_deref() == call_bot);
    let requests = speaker.as_ref().map(|view| cx.opened(&view.turn)).unwrap_or_default();
    let waiting = !requests.is_empty();
    let status = if waiting {
        "waiting"
    } else if live {
        "running"
    } else {
        match call_status(call.text("status")) {
            Some("running") => "stopped",
            Some(other) => other,
            None => "done",
        }
    };
    let ended = status != "running" && status != "waiting";
    let finished = truthy_i64(call.whole("finished"))
        .or_else(|| if ended { Some(run.finished.unwrap_or(call.whole("started").unwrap_or(0))).filter(|v| *v != 0) } else { None });
    let fill = Box::new(move || {
        let chat = cx.chat(&run.chat_id);
        let bot_name = cx.state.bot(call.text("botId").unwrap_or_default()).map(|bot| bot.name.as_str());
        let steps = cx.steps(run);
        let own = call_steps(steps.iter(), call);
        let failure = run.extra.list("failures").iter().find(|failure| failure.text("botId") == call_bot).and_then(|failure| failure.text("detail"));
        let intent = speaker.and_then(|view| clip(Some(&cx.scrubbed(&view.intent)), 200));
        let mut row = Map::new();
        row.insert("id".into(), call.at("id").clone());
        row.insert("kind".into(), "agent".into());
        row.insert("label".into(), clip(bot_name, 80).unwrap_or_else(|| "Agent".into()).into());
        row.insert("chatId".into(), run.chat_id.as_str().into());
        row.insert("runId".into(), run.id.as_str().into());
        if let Some(fork) = Some(run.extra.at("forkId")).filter(|fork| bk_base::json::truthy(fork)) {
            row.insert("forkId".into(), fork.clone());
        }
        insert_some(&mut row, "botId", chat.map(|chat| chat.bot_id.as_str()));
        row.insert("workerBotId".into(), call.at("botId").clone());
        for key in ["model", "reasoningEffort"] {
            if call.truthy(key) {
                row.insert(key.into(), call.at(key).clone());
            }
        }
        row.insert("status".into(), status.into());
        if !call.at("started").is_null() {
            row.insert("started".into(), call.at("started").clone());
        }
        insert_some(&mut row, "finished", finished);
        insert_some(&mut row, "intent", intent);
        if let Some(last) = own.last() {
            row.insert("latest".into(), Value::Object(step_view(last, cx.scrub)));
        }
        row.insert("steps".into(), own.len().into());
        if status == "failed" && failure.is_some_and(|text| !text.is_empty()) {
            insert_some(&mut row, "detail", clip(failure.map(|text| cx.scrubbed(text)).as_deref(), 300));
        }
        // Stop ends the turn the call is part of: it is the person's turn, answered by this bot.
        if live {
            row.insert("stoppable".into(), true.into());
        }
        if waiting {
            row.insert("requests".into(), Value::Array(requests.iter().filter_map(|view| view.get("id").cloned()).collect()));
        }
        Value::Object(row)
    });
    Line { status, started: call.whole("started"), finished, fill }
}

/// How long the bot has worked on a task, as `(started, finished)`: the turns it had, one after another without the time
/// between them. It is counted back from the turn under way, or from the last one's end, so an app that subtracts the two
/// says how long the work took and not how long ago it was handed over. Nothing before its first turn.
fn time_worked(cx: &Context, task: &Value) -> Option<(i64, Option<i64>)> {
    let review = task.filled("reviewChatId");
    let turns = cx.runs().of_task.get(task.text("id")?)?.iter().filter(|run| review != Some(run.chat_id.as_str()));
    let (mut under_way, mut last, mut before) = (None, None, 0);
    for run in turns {
        match run.finished {
            Some(finished) if !run.is_working() => {
                before += (finished - run.time).max(0);
                last = last.max(Some(finished));
            }
            _ if run.is_working() => under_way = under_way.max(Some(run.time)),
            _ => {}
        }
    }
    match (under_way, last) {
        (Some(since), _) => Some((since - before, None)),
        (None, Some(last)) => Some((last - before, Some(last))),
        (None, None) => None,
    }
}

/// What a task waits for, when it waits for others: "Waiting for “Release 2”", or "… and 2 more".
fn held_by(cx: &Context, task: &Value) -> Option<String> {
    let open: Vec<&Value> = task
        .list("dependsOn")
        .iter()
        .filter_map(|id| cx.state.doc(Docs::Tasks, id.as_str()?))
        .filter(|other| !matches!(other.text("status"), Some("done" | "archived")))
        .collect();
    let title = clip(Some(&cx.scrubbed(open.first()?.text("title").unwrap_or_default())), 80).unwrap_or_else(|| "another task".into());
    Some(match open.len() {
        1 => format!("Waiting for “{title}”"),
        more => format!("Waiting for “{title}” and {} more", more - 1),
    })
}

/// What the bot of a turn does now: the step of its plan that is under way, else what it says it does, else its tool.
fn doing_now(cx: &Context, run: &Run, steps: &[Step]) -> Option<String> {
    let step = run.extra.list("todos").iter().find(|todo| todo.text("status") == Some("in_progress")).and_then(|todo| todo.filled("title"));
    let intent = || cx.turn_of(run).map(|view| view.intent.clone());
    let tool = || steps.iter().rev().find(|step| step.status.as_deref() == Some("Running")).and_then(|step| step.label.clone());
    let said = step.map(str::to_owned).or_else(|| intent().filter(|intent| !js::trim(intent).is_empty())).or_else(tool)?;
    clip(Some(&cx.scrubbed(&said)), 200)
}

fn handoff_row<'a>(cx: &'a Context<'_>, run: &'a Run, handoff: &'a Value) -> Option<Line<'a>> {
    let task = cx.state.doc(Docs::Tasks, handoff.text("taskId")?)?;
    let active = active_handoff_run(cx, task);
    let in_flight = active.is_some() || task.text("id").is_some_and(|id| cx.hub.ports.board.is_starting(id));
    // A follow-up can move its own task to Later before the turn ends.
    if task.text("status") == Some("later") && !in_flight {
        return None;
    }
    let work = active.or_else(|| last_task_run(cx, task));
    let thread = task.filled("threadChatId").and_then(|id| cx.chat(id));
    let merged = task.text("status") == Some("done")
        || task.at("prMerged") == &Value::Bool(true)
        || js::string(task.at("prState")).to_uppercase().replace("UNDEFINED", "").replace("NULL", "") == "MERGED"
        || ((task.truthy("mergeCommit")
            || task.truthy("mergedSha")
            || thread.is_some_and(|thread| thread.extra.at("job").text("state") == Some("brought-in")))
            && !in_flight);
    let gate = if merged { None } else { person_gate(task) };
    // A stopped task reads stopped on the row that handed it off, in the grace period and after it.
    // A merged or finished task reads done; a person gate reads waiting with its reason.
    let status = if handoff.truthy("stopped") || task_stopped(task) {
        "stopped"
    } else if merged {
        "done"
    } else if task.text("status") == Some("archived") {
        "stopped"
    } else if task.text("status") == Some("blocked") {
        "failed"
    } else if gate.is_some() {
        "waiting"
    } else if in_flight {
        "running"
    } else if task.text("status") == Some("review") {
        "review"
    } else if task.text("status") == Some("ready") {
        if held_by(cx, task).is_some() { "held" } else { "queued" }
    } else if let Some(work) = work.filter(|work| work.status != "Working") {
        match work.status.as_str() {
            "Stopped" => "stopped",
            "Needs you" | "Failed" => "failed",
            _ => "done",
        }
    } else {
        "running"
    };
    let given = handoff.whole("started");
    let worked = time_worked(cx, task);
    let ended = matches!(status, "done" | "failed" | "stopped");
    let (started, finished) = if ended {
        let finished = handoff.whole("finished").or_else(|| work.and_then(|work| work.finished)).or_else(|| task.whole("updatedAt")).or(given);
        // Its end is when it was accepted or given up; the time is still the bot's own.
        let took = worked.and_then(|(started, finished)| Some(finished? - started));
        (took.zip(finished).map(|(took, finished)| finished - took).or(given), finished)
    } else if status == "running" {
        (worked.map(|(started, _)| started).or(given), None)
    } else {
        // Nothing works on it, so its time stands still.
        worked.map_or((given, given), |(started, finished)| (Some(started), finished.or(Some(started))))
    };
    let stoppable = active.is_some();
    let fill = Box::new(move || {
        let chat = cx.chat(&run.chat_id);
        let steps = work.map(|work| cx.steps(work)).unwrap_or_default();
        let detail = match (&gate, status) {
            (Some((_, text)), "waiting") => Some(text.clone()),
            (_, "failed") if task.truthy("problem") => clip(Some(&cx.scrubbed(task.text("problem").unwrap_or_default())), 300),
            (_, "review") => Some("Waiting for review".to_owned()),
            (_, "held") => held_by(cx, task),
            (_, "queued") if worked.is_some() => Some("Sent back, waiting for its bot".to_owned()),
            (_, "queued") => Some("Waiting for its bot".to_owned()),
            _ => None,
        };
        let preview = if status == "done" && task.truthy("result") { clip(Some(js::trim(&cx.scrubbed(&js::string(task.at("result"))))), 200) } else { None };
        let mut row = Map::new();
        row.insert("id".into(), handoff.at("id").clone());
        row.insert("kind".into(), "task".into());
        row.insert("label".into(), clip(Some(&cx.scrubbed(task.text("title").unwrap_or_default())), 80).unwrap_or_else(|| "Task".into()).into());
        row.insert("chatId".into(), run.chat_id.as_str().into());
        row.insert("runId".into(), run.id.as_str().into());
        if bk_base::json::truthy(run.extra.at("forkId")) {
            row.insert("forkId".into(), run.extra.at("forkId").clone());
        }
        row.insert("taskId".into(), task.at("id").clone());
        insert_some(&mut row, "botId", chat.map(|chat| chat.bot_id.as_str()));
        row.insert("workerBotId".into(), handoff.at("botId").clone());
        if let Some(model) = work.and_then(|work| work.model.as_ref()) {
            insert_some(&mut row, "model", worker_model(model));
            if let Some(effort) = model.filled("reasoningEffort") {
                row.insert("reasoningEffort".into(), effort.into());
            }
        }
        row.insert("status".into(), known_word(status).into());
        if known_word(status) != status {
            row.insert("state".into(), status.into());
        }
        insert_some(&mut row, "started", started);
        insert_some(&mut row, "finished", finished);
        if status == "running" {
            insert_some(&mut row, "now", work.and_then(|work| doing_now(cx, work, &steps)));
        }
        if let Some(last) = steps.last() {
            row.insert("latest".into(), Value::Object(step_view(last, cx.scrub)));
        }
        row.insert("steps".into(), steps.len().into());
        insert_some(&mut row, "detail", detail.filter(|detail| !detail.is_empty()));
        if status == "waiting"
            && let Some((reason, _)) = &gate
        {
            row.insert("gateReason".into(), reason.as_str().into());
        }
        if stoppable {
            row.insert("stoppable".into(), true.into());
        }
        insert_some(&mut row, "resultPreview", preview);
        Value::Object(row)
    });
    Some(Line { status, started, finished, fill })
}

/// The steps of one agent of a run, in order, by agent id.
fn steps_by_agent<'a>(steps: impl Iterator<Item = &'a Step>) -> HashMap<&'a str, Vec<&'a Step>> {
    let mut by: HashMap<&str, Vec<&Step>> = HashMap::new();
    for step in steps {
        if let Some(agent) = step.extra.filled("agentId") {
            by.entry(agent).or_default().push(step);
        }
    }
    by
}

fn delegation_visible(cx: &Context<'_>, run: &Run, entry: &Value) -> bool {
    entry.object("delegationSender").is_some_and(|sender| cx.hub.delegation_authorized(cx.ws, cx.state, run, &Sender::of(sender), entry))
}

// A command can outlive the delegated job or its nested router worker.
// Follow only this run's recorded ownership. Ambiguous or cyclic ancestry
// must not make a private command visible as an ordinary command.
fn command_visible(cx: &Context<'_>, run: &Run, job: &Value, private: &HashSet<&str>) -> bool {
    if private.is_empty() {
        return true;
    }
    let asks = run.extra.list("teamwork");
    let agents = run.extra.list("agents");
    let Some(mut owner) = job.filled("agentId").filter(|id| private.contains(id)) else {
        return !job.filled("id").is_some_and(|id| {
            private.contains(id) || asks.iter().any(|ask| ask.yes("delegated") && ask.list("steps").iter().any(|step| step.text("id") == Some(id)))
        });
    };
    for _ in 0..=agents.len() {
        let mut matches = asks.iter().filter(|ask| ask.yes("delegated") && (ask.text("id") == Some(owner) || ask.text("toolCallId") == Some(owner)));
        let mut parents = agents.iter().filter(|agent| agent.text("id") == Some(owner)).filter_map(|agent| agent.filled("parentAgentId"));
        if let Some(ask) = matches.next() {
            return matches.next().is_none() && parents.next().is_none() && delegation_visible(cx, run, ask);
        }
        let Some(parent) = parents.next() else { return false };
        if parents.next().is_some() {
            return false;
        }
        owner = parent;
    }
    false
}

// Never borrow a helper's general transcript. The same bot and scoped
// holder may work in other conversations or for another audience.
fn delegation_messages(cx: &Context<'_>, run: &Run, entry: &Value) -> Vec<Value> {
    let mut jobs = Vec::new();
    let chat = cx.chat(&run.chat_id);
    for candidate in cx.state.runs() {
        if candidate.chat_id != run.chat_id || !on_open_fork(chat, candidate) {
            continue;
        }
        for job in candidate.extra.list("teamwork") {
            if job.yes("delegated")
                && job.at("botId") == entry.at("botId")
                && job.at("threadId") == entry.at("threadId")
                && job.at("delegationScope") == entry.at("delegationScope")
                && delegation_visible(cx, candidate, job)
            {
                jobs.push(job);
            }
        }
    }
    jobs.sort_by_key(|job| job.whole("started"));
    let mut messages = Vec::new();
    for job in jobs {
        let mut add = |role: &str, text: &str, time: &Value, steered: bool| {
            let mut message = json!({"role":role, "text":cx.scrubbed(text), "time":time, "jobId":job.at("id")});
            if steered {
                message.put("steered", true);
            }
            if role == "user" && (steered || job.yes("fromPerson")) {
                message.put("fromPerson", true);
                if let Some(name) = job.at("delegationSender").at("author").filled("name") {
                    message.put("by", cx.scrubbed(name));
                }
            }
            messages.push(message);
        };
        if let Some(text) = job.filled("message") {
            add("user", text, job.at("started"), false);
        }
        for steer in job.list("steers") {
            if let Some(text) = steer.filled("text") {
                add("user", text, steer.at("time"), true);
            }
        }
        if let Some(text) = job.filled("reply").filter(|_| job.text("status") == Some("answered")) {
            add("assistant", text, job.at("finished"), false);
        }
        if job.at("id") == entry.at("id") {
            break;
        }
    }
    messages
}

fn child_row<'a>(cx: &'a Context<'_>, run: &'a Run, agent: &'a Value, mut open: Vec<Value>) -> Line<'a> {
    let id = agent.text("id").unwrap_or_default();
    let ask = run.extra.list("teamwork").iter().find(|entry| entry.text("id") == Some(id));
    let nested: Vec<&Value> = run.extra.list("agents").iter().filter(|entry| entry.text("parentAgentId") == Some(id)).collect();
    let live = cx.hub.children.get(id);
    let nested_live = nested.iter().any(|entry| entry.text("id").is_some_and(|id| cx.hub.children.has(id)));
    let run_ended = run.status != "Working" && !cx.active_here(run);
    if let Some(live) = &live {
        open.extend(cx.opened(&live.turn));
    }
    for entry in &nested {
        if let Some(child) = entry.text("id").and_then(|id| cx.hub.children.get(id)) {
            open.extend(cx.opened(&child.turn));
        }
    }
    let raw = row_status(agent.text("status"));
    let background_running = agent.truthy("childWork") && !agent.truthy("finished") && (live.is_some() || nested_live);
    let status = if !open.is_empty() {
        "waiting"
    } else if raw == "running" && live.is_none() && !nested_live && !background_running && run_ended {
        match run.status.as_str() {
            "Stopped" => "stopped",
            "Needs you" | "Failed" => "failed",
            _ => "done",
        }
    } else {
        raw
    };
    let ended = status != "running" && status != "waiting";
    let finished = truthy_i64(agent.whole("finished")).or_else(|| if ended { truthy_i64(run.finished.or(agent.whole("started"))) } else { None });
    let fill = Box::new(move || {
        // A teammate owns its steps. Listing persistent threads must not
        // page in every parent run's steps after a restart.
        let held = if ask.is_some() && nested.is_empty() { Arc::default() } else { cx.steps(run) };
        let steps_of = steps_by_agent(held.iter());
        let chat = cx.chat(&run.chat_id);
        let ask_steps: Vec<Step> = ask
            .map(|ask| ask.list("steps").iter().map(|step| <Step as bk_state::Doc>::from_map(step.as_object().cloned().unwrap_or_default())).collect())
            .unwrap_or_default();
        let own_steps: Vec<&Step> = if ask.is_some() { ask_steps.iter().collect() } else { steps_of.get(id).cloned().unwrap_or_default() };
        let mut steps = own_steps.clone();
        if !nested.is_empty() {
            let mut nested_steps: Vec<&Step> = Vec::new();
            for entry in &nested {
                if let Some(list) = entry.text("id").and_then(|id| steps_of.get(id)) {
                    nested_steps.extend(list.iter().copied());
                }
            }
            if !nested_steps.is_empty() {
                let mut all: Vec<&Step> = nested_steps;
                all.extend(own_steps.iter().copied());
                all.sort_by_key(|step| step.started.unwrap_or(0));
                steps = all;
            }
        }
        let active_nested = nested.iter().rev().find(|entry| row_status(entry.text("status")) == "running");
        let detail = if status == "failed" || status == "stopped" {
            let said = agent.get("detail").filter(|v| !v.is_null()).or_else(|| ask.and_then(|ask| ask.get("error")).filter(|v| !v.is_null()));
            clip(said.and_then(Value::as_str), 300)
        } else {
            None
        };
        let said_intent = agent
            .get("intent")
            .filter(|v| !v.is_null())
            .or_else(|| ask.and_then(|ask| ask.get("intent")).filter(|v| !v.is_null()))
            .and_then(Value::as_str)
            .map(|text| cx.scrubbed(text));
        let intent = clip(said_intent.as_deref(), 200).or_else(|| {
            active_nested.and_then(|entry| {
                let own = entry.get("intent").and_then(Value::as_str).map(|text| cx.scrubbed(text));
                match own {
                    Some(text) => clip(Some(&text), 200),
                    None => clip(entry.text("name"), 200),
                }
            })
        });
        let preview = if status == "done" {
            let said = ask.and_then(|ask| ask.get("reply")).filter(|v| !v.is_null()).or_else(|| agent.get("result").filter(|v| !v.is_null()));
            said.and_then(Value::as_str).and_then(|text| clip(Some(js::trim(&cx.scrubbed(text))), 200))
        } else {
            None
        };
        let mut row = Map::new();
        row.insert("id".into(), agent.at("id").clone());
        row.insert(
            "kind".into(),
            if ask.is_some() {
                "teammate"
            } else if agent.truthy("childWork") {
                "subagent"
            } else {
                "helper"
            }
            .into(),
        );
        row.insert("label".into(), clip(agent.text("name"), 80).unwrap_or_else(|| "Helper".into()).into());
        row.insert("chatId".into(), run.chat_id.as_str().into());
        row.insert("runId".into(), run.id.as_str().into());
        if bk_base::json::truthy(run.extra.at("forkId")) {
            row.insert("forkId".into(), run.extra.at("forkId").clone());
        }
        insert_some(&mut row, "taskId", run.task_id.as_deref().filter(|id| !id.is_empty()));
        insert_some(&mut row, "botId", chat.map(|chat| chat.bot_id.as_str()));
        if let Some(ask) = ask {
            if ask.yes("delegated") {
                row.put("delegated", true);
                row.put("threadId", ask.at("threadId").clone());
                let sender = ask.at("delegationSender");
                if !ask.truthy("remote") && !sender.yes("channelOwner") && sender.list("also").is_empty() {
                    row.put("messageable", true);
                }
                if let Some(title) = ask.filled("title") {
                    row.put("title", cx.scrubbed(title));
                }
            }
            if !ask.at("botId").is_null() {
                row.insert("workerBotId".into(), ask.at("botId").clone());
            }
            if let Some(host) = ask.at("remote").get("hostName").filter(|host| bk_base::json::truthy(host)) {
                row.insert("host".into(), host.clone());
            }
        }
        for key in ["model", "reasoningEffort"] {
            if agent.truthy(key) {
                row.insert(key.into(), agent.at(key).clone());
            }
        }
        row.insert("status".into(), status.into());
        if !agent.at("started").is_null() {
            row.insert("started".into(), agent.at("started").clone());
        }
        insert_some(&mut row, "finished", finished);
        insert_some(&mut row, "intent", intent);
        if let Some(last) = steps.last() {
            row.insert("latest".into(), Value::Object(step_view(last, cx.scrub)));
        }
        row.insert("steps".into(), steps.len().into());
        if let Some(detail) = detail {
            row.insert("detail".into(), cx.scrubbed(&detail).into());
        }
        if agent.truthy("stoppable") && !ended {
            row.insert("stoppable".into(), true.into());
        }
        // The requests it waits on, by id: the worker's view shows them where it answers them.
        if !open.is_empty() {
            row.insert("requests".into(), Value::Array(open.iter().filter_map(|view| view.get("id").cloned()).collect()));
        }
        // The worker that started it. Router workers under a listed parent roll up into it (the list),
        // so today only a row whose parent isn't in its run carries this.
        if agent.truthy("parentAgentId") {
            row.insert("parentAgentId".into(), agent.at("parentAgentId").clone());
        }
        insert_some(&mut row, "resultPreview", preview);
        // A person can write to it: `messageWorker` steers it while it works and continues it after ("worker-message-v1").
        if agent.truthy("spec") && ask.is_none_or(|ask| !ask.yes("delegated")) {
            row.insert("messageable".into(), true.into());
        }
        Value::Object(row)
    });
    Line { status, started: agent.whole("started"), finished, fill }
}

/// A command that a call left running in the background. It works for the chat until it ends, also when the turn is over.
fn command_row<'a>(cx: &'a Context<'_>, run: &'a Run, job: &'a Value) -> Line<'a> {
    let status = row_status(job.text("status"));
    let finished = truthy_i64(job.whole("finished"));
    let fill = Box::new(move || {
        let said = |key: &str, most: usize| job.filled(key).and_then(|text| clip(Some(&cx.scrubbed(text)), most));
        let mut row = Map::new();
        row.insert("id".into(), job.at("id").clone());
        row.insert("kind".into(), "command".into());
        row.insert("label".into(), said("label", 80).unwrap_or_else(|| "Command".into()).into());
        row.insert("chatId".into(), run.chat_id.as_str().into());
        row.insert("runId".into(), run.id.as_str().into());
        if bk_base::json::truthy(run.extra.at("forkId")) {
            row.insert("forkId".into(), run.extra.at("forkId").clone());
        }
        insert_some(&mut row, "taskId", run.task_id.as_deref().filter(|id| !id.is_empty()));
        insert_some(&mut row, "botId", cx.chat(&run.chat_id).map(|chat| chat.bot_id.as_str()));
        row.insert("status".into(), status.into());
        insert_some(&mut row, "started", job.whole("started"));
        insert_some(&mut row, "finished", finished);
        insert_some(&mut row, "intent", said("command", 200));
        row.insert("steps".into(), 0.into());
        insert_some(&mut row, "detail", said("detail", 300));
        if status == "running" {
            row.insert("stoppable".into(), true.into());
        }
        insert_some(&mut row, "parentAgentId", job.filled("agentId"));
        Value::Object(row)
    });
    Line { status, started: job.whole("started"), finished, fill }
}

impl Hub {
    /// Every subagent, teammate, handed over task and background command that works now or ended lately, for Activity,
    /// Threads and the chat ("child-work-v1"). What works or waits for the person comes first, the newest start first. Then
    /// the tasks that nobody works on now, and the finished ones by when they ended, a day at most, and 40 at most.
    pub fn child_work_list(&self, ws: &Workspace, state: &State, now: i64) -> Vec<Value> {
        let scrub = self.ports.scrub.clone();
        self.child_work_kept(&Context::new(self, ws, state, &*scrub), now)
    }

    /// [`Self::child_work_list`] for who asks once and doesn't hold the state (`botkins workers list`). The state is held to
    /// take it and the turns that run at one moment, and is free while the rows are made: their steps can be on disk.
    pub fn child_work_now(&self, ws: &Workspace, now: i64) -> Vec<Value> {
        let (state, turns) = {
            let held = ws.read();
            (held.snapshot(), ws.active.all())
        };
        // Take each speaker and intent together before any board callbacks, scrubbing or step reads. A busy turn
        // must not make us wait for its mutex with the workspace held.
        let turns = turns.into_iter().map(|turn| (turn.chat_id.clone(), TurnView::take(turn))).collect();
        let scrub = self.ports.scrub.clone();
        self.child_work_kept(&Context { turns: Some(turns), ..Context::new(self, ws, &state, &*scrub) }, now)
    }

    /// The rows, keeping what was read of steps for the next list.
    fn child_work_kept(&self, cx: &Context, now: i64) -> Vec<Value> {
        let rows = self.child_work_rows(cx, now);
        self.glances.keep(&cx.glanced.lock());
        rows
    }

    /// Reads the steps the list is made of, as far as they are on disk alone. The state is held for a look at which ones
    /// they are, and free while they are read.
    pub fn child_work_ready(&self, ws: &Workspace, now: i64) {
        let unread = {
            let state = ws.snapshot();
            let cx = Context { unread: Some(Mutex::default()), ..Context::new(self, ws, &state, &|_| String::new()) };
            self.child_work_rows(&cx, now);
            cx.unread.map(Mutex::into_inner).unwrap_or_default()
        };
        for run in unread {
            self.glances.of(&run);
        }
    }

    fn child_work_rows<'a>(&self, cx: &Context<'a>, now: i64) -> Vec<Value> {
        let (ws, state) = (cx.ws, cx.state);
        let live_runs: HashSet<String> = self.children.runs().into_iter().collect();
        let cutoff = now - CHILD_WORK_KEEP_MS;
        let mut lines: Vec<Line> = Vec::new();
        // One durable worker per chat and thread. Select the latest job
        // before materializing any rows or loading their histories.
        let mut threads: BTreeMap<(&str, &str), (&Run, &Value, &Value)> = BTreeMap::new();
        let mut pending = Vec::new();
        for row in self.ports.board.mcp_rows(ws, state) {
            let status = match row.text("status") {
                Some("running") => "running",
                Some("waiting") => "waiting",
                _ => "ended",
            };
            lines.push(Line { status, started: row.whole("started"), finished: row.whole("finished"), fill: Box::new(move || row) });
        }
        for run in state.runs() {
            let agents = run.extra.list("agents");
            let calls = run.extra.list("calls");
            let handoffs = run.extra.list("taskHandoffs");
            let commands = run.extra.list(BACKGROUND_JOBS);
            if agents.is_empty() && calls.is_empty() && handoffs.is_empty() && commands.is_empty() {
                continue;
            }
            let chat = cx.chat(&run.chat_id);
            if chat.is_some_and(Chat::is_main) && !on_open_fork(chat, run) {
                continue;
            }
            let old = run.finished.unwrap_or(run.time) < cutoff && run.status != "Working" && !live_runs.contains(&run.id);
            // A task handed to another bot outlives the turn that made it: its row stays while the task works or waits on you.
            for handoff in handoffs {
                lines.extend(handoff_row(cx, run, handoff).filter(|line| !old || line.is_open()));
            }
            // So does the row of a server that was left on.
            let private = delegated_ids(&run.extra);
            lines.extend(
                commands
                    .iter()
                    .filter(|job| command_visible(cx, run, job, &private))
                    .map(|job| command_row(cx, run, job))
                    .filter(|line| !old || line.is_open()),
            );
            if old && !run.extra.list("teamwork").iter().any(|ask| ask.yes("delegated")) {
                continue;
            }
            for call in calls.iter().filter(|_| !old) {
                lines.push(call_row(cx, run, call));
            }
            if !agents.is_empty() {
                let ids: HashSet<&str> = agents.iter().filter_map(|agent| agent.text("id")).collect();
                for agent in agents {
                    // Nested Router pre-work workers (Draft/Review/Revise/Escalate) launched on behalf of a parent
                    // subagent or teammate ask roll up into that parent task's single row.
                    if let Some(parent) = agent.filled("parentAgentId") {
                        let own = agent.text("id") == Some(parent);
                        if agents.len() > 1 {
                            if ids.contains(parent) {
                                continue;
                            }
                        } else if own {
                            continue;
                        }
                    }
                    if let Some(ask) = run.extra.list("teamwork").iter().find(|row| row.at("id") == agent.at("id") && row.yes("delegated")) {
                        let Some(thread) = ask.filled("threadId") else { continue };
                        let key = (run.chat_id.as_str(), thread);
                        if threads.get(&key).is_none_or(|(_, _, prior)| ask.whole("started") >= prior.whole("started")) {
                            threads.insert(key, (run, agent, ask));
                        }
                        if ask.text("status") == Some("waiting") {
                            pending.push((key, run, ask));
                        }
                    } else if !old && !agent.filled("id").is_some_and(|id| private.contains(id)) {
                        lines.push(child_row(cx, run, agent, Vec::new()));
                    }
                }
            }
        }
        let ended = |line: &Line| line.finished.or(line.started).unwrap_or(0);
        let (mut running, rest): (Vec<Line>, Vec<Line>) = lines.into_iter().partition(Line::is_live);
        let (mut waiting, mut finished): (Vec<Line>, Vec<Line>) = rest.into_iter().partition(Line::is_open);
        finished.retain(|line| ended(line) >= cutoff);
        finished.sort_by_key(|line| std::cmp::Reverse(ended(line)));
        finished.truncate(CHILD_WORK_KEEP);
        // A queued follow-up can replace the row while the worker still
        // needs approval for a previous job in this same thread.
        let mut requests = HashMap::<_, Vec<Value>>::new();
        for (key, run, ask) in pending {
            if let Some((_, _, latest)) = threads.get(&key)
                && ask.at("id") != latest.at("id")
                && ask.at("delegationScope") == latest.at("delegationScope")
                && ask.at("botId") == latest.at("botId")
                && let Some(live) = ask.text("id").and_then(|id| self.children.get(id))
                && delegation_visible(cx, run, ask)
            {
                requests.entry(key).or_default().extend(cx.opened(&live.turn));
            }
        }
        for (key, (run, agent, ask)) in threads {
            if !delegation_visible(cx, run, ask) {
                continue;
            }
            let line = child_row(cx, run, agent, requests.remove(&key).unwrap_or_default());
            if line.is_live() {
                running.push(line);
            } else {
                finished.push(line);
            }
        }
        running.sort_by_key(|line| std::cmp::Reverse(line.started.unwrap_or(0)));
        waiting.sort_by_key(|line| std::cmp::Reverse(ended(line)));
        finished.sort_by_key(|line| std::cmp::Reverse(ended(line)));
        running.into_iter().chain(waiting).chain(finished).map(Line::fill).collect()
    }

    /// One child in full, for its Open view: the task it was given, every step (without tool text:
    /// `stepDetail` reads that), any captured reasoning, and its result. Nothing when it isn't in
    /// that chat.
    pub fn child_work_detail(&self, ws: &Workspace, state: &State, chat_id: &str, id: &str) -> Value {
        let scrub = self.ports.scrub.clone();
        let cx = Context::new(self, ws, state, &*scrub);
        let chat = cx.chat(chat_id);
        let mine = |run: &&Run| run.chat_id == chat_id && on_open_fork(chat, run);
        let find = |key: &str| state.runs().iter().filter(mine).find(|run| run.extra.list(key).iter().any(|entry| entry.text("id") == Some(id)));
        if let Some(run) = find("calls") {
            let call = run.extra.list("calls").iter().find(|call| call.text("id") == Some(id)).cloned().unwrap_or(Value::Null);
            return call_detail(&cx, run, &call);
        }
        if let Some(run) = find("taskHandoffs") {
            let handoff = run.extra.list("taskHandoffs").iter().find(|handoff| handoff.text("id") == Some(id)).cloned().unwrap_or(Value::Null);
            return handoff_detail(&cx, run, &handoff);
        }
        if let Some(run) = find(BACKGROUND_JOBS) {
            let job = run.extra.list(BACKGROUND_JOBS).iter().rfind(|job| job.text("id") == Some(id)).cloned().unwrap_or(Value::Null);
            if !command_visible(&cx, run, &job, &delegated_ids(&run.extra)) {
                return Value::Null;
            }
            return command_detail(&cx, run, &job);
        }
        let Some(run) = find("agents") else { return Value::Null };
        let agent = run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(id)).cloned().unwrap_or(Value::Null);
        let ask = run.extra.list("teamwork").iter().find(|entry| entry.text("id") == Some(id));
        let delegated = ask.filter(|entry| entry.yes("delegated"));
        // Nested work is only exposed through the authorized parent detail.
        if delegated.map_or_else(|| delegated_ids(&run.extra).contains(id), |entry| !delegation_visible(&cx, run, entry)) {
            return Value::Null;
        }
        let nested: Vec<&Value> = run.extra.list("agents").iter().filter(|entry| entry.text("parentAgentId") == Some(id)).collect();
        let nested_ids: HashSet<&str> = nested.iter().filter_map(|entry| entry.text("id")).collect();
        let ask_steps: Vec<Step> = ask
            .map(|ask| ask.list("steps").iter().map(|step| <Step as bk_state::Doc>::from_map(step.as_object().cloned().unwrap_or_default())).collect())
            .unwrap_or_default();
        let own: Vec<&Step> =
            if ask.is_some() { ask_steps.iter().collect() } else { run.steps.iter().filter(|step| step.extra.text("agentId") == Some(id)).collect() };
        let nested_steps: Vec<&Step> = if nested_ids.is_empty() {
            Vec::new()
        } else {
            run.steps.iter().filter(|step| step.extra.text("agentId").is_some_and(|agent| nested_ids.contains(agent))).collect()
        };
        let steps: Vec<&Step> = if nested_steps.is_empty() {
            own
        } else {
            let mut all = nested_steps;
            all.extend(own);
            all.sort_by_key(|step| step.started.unwrap_or(0));
            all
        };
        // Rolled-up workers can reuse reasoning IDs from another session.
        let mut reasoning: Vec<Value> = Vec::new();
        for child in &nested {
            for item in child.list("reasoning") {
                let mut item = item.clone();
                let rid = format!("{}:{}", child.text("id").unwrap_or("undefined"), js::string(item.at("id")));
                if let Some(map) = item.as_object_mut() {
                    map.insert("id".into(), rid.into());
                }
                reasoning.push(item);
            }
        }
        let own_reasoning = ask.map(|ask| ask.at("reasoning")).filter(|v| !v.is_null()).unwrap_or_else(|| agent.at("reasoning"));
        reasoning.extend(own_reasoning.as_array().cloned().unwrap_or_default());
        reasoning.retain(|item| item.text("text").is_some_and(|text| !js::trim(text).is_empty()));
        reasoning.sort_by_key(|item| item.whole("started").unwrap_or(0));
        let reasoning: Vec<Value> = reasoning.iter().map(|item| reasoning_view(&cx, item)).collect();
        // Only include messages that belong to this specific teammate ask. Never read the shared
        // chat-wide helper transcript for fresh or scoped (project/task/epic) asks, or across
        // multiple asks in a chat.
        let mut ask_messages: Option<Vec<Value>> = None;
        if let Some(ask) = ask.filter(|ask| !ask.truthy("remote") && !ask.yes("delegated")) {
            if ask.list("messages").is_empty() {
                let session = ask.text("session");
                if session.is_none() || session == Some("chat") {
                    // Legacy asks recorded before askId/ask.messages existed: only match messages tagged with this askId,
                    // or fall back to chat.helpers[botId] strictly when no other ask shares that helper session and
                    // the message falls within this ask's [started, finished] window.
                    let helper_messages =
                        chat.map(|chat| chat.extra.at("helpers").at(ask.text("botId").unwrap_or_default()).list("messages")).unwrap_or_default();
                    if !helper_messages.is_empty() {
                        let tagged: Vec<Value> =
                            helper_messages.iter().filter(|m| m.text("askId") == Some(ask.text("id").unwrap_or_default())).cloned().collect();
                        if !tagged.is_empty() {
                            ask_messages = Some(tagged);
                        } else {
                            let end = agent.at("finished").as_f64().map_or(f64::INFINITY, |finished| finished + 1000.0);
                            let start = agent.at("started").as_f64().unwrap_or(f64::NAN) - 1000.0;
                            ask_messages = Some(
                                helper_messages
                                    .iter()
                                    .filter(|m| {
                                        !m.truthy("askId")
                                            && m.text("text").is_some_and(|text| !js::trim(text).is_empty())
                                            && m.at("time").as_f64().is_some_and(|time| time >= start && time <= end)
                                    })
                                    .cloned()
                                    .collect(),
                            );
                        }
                    }
                }
            } else {
                ask_messages = Some(ask.list("messages").to_vec());
            }
        }
        let said = |m: &Value| {
            let mut out = Map::new();
            out.insert("role".into(), if m.text("role") == Some("assistant") { "assistant" } else { "user" }.into());
            out.insert("text".into(), clip(Some(&cx.scrubbed(m.text("text").unwrap_or_default())), 4000).unwrap_or_default().into());
            if truthy_i64(m.whole("time")).is_some() {
                out.insert("time".into(), m.at("time").clone());
            }
            if m.truthy("steered") {
                out.insert("steered".into(), true.into());
            }
            if let Some(name) = m.at("author").filled("name") {
                out.insert("by".into(), name.into());
            }
            Value::Object(out)
        };
        let recent: Option<Vec<Value>> = match &ask_messages {
            Some(messages) if !messages.is_empty() => {
                let texts: Vec<&Value> =
                    messages.iter().filter(|m| m.text("text").is_some()).filter(|m| !js::trim(m.text("text").unwrap_or_default()).is_empty()).collect();
                let from = texts.len().saturating_sub(12);
                Some(
                    texts[from..]
                        .iter()
                        .map(|m| {
                            let mut out = Map::new();
                            out.insert("role".into(), if m.text("role") == Some("assistant") { "assistant" } else { "user" }.into());
                            out.insert("text".into(), clip(Some(&cx.scrubbed(m.text("text").unwrap_or_default())), 4000).unwrap_or_default().into());
                            if truthy_i64(m.whole("time")).is_some() {
                                out.insert("time".into(), m.at("time").clone());
                            }
                            Value::Object(out)
                        })
                        .collect(),
                )
            }
            _ if ask.is_none() && !agent.list("messages").is_empty() => Some(agent.list("messages").iter().map(&said).collect()),
            _ => None,
        };
        // What people wrote that waits for its turn to end.
        let queued: Option<Vec<Value>> = if ask.is_none() && !agent.list("queued").is_empty() {
            Some(
                agent
                    .list("queued")
                    .iter()
                    .map(|m| {
                        let mut out = said(m).as_object().cloned().unwrap_or_default();
                        out.insert("id".into(), m.at("id").clone());
                        Value::Object(out)
                    })
                    .collect(),
            )
        } else {
            None
        };
        let mut prompt = scrub_value(&cx, ask.map(|ask| ask.at("message")).filter(|v| !v.is_null()).unwrap_or_else(|| agent.at("prompt")));
        let result = scrub_value(&cx, ask.map(|ask| ask.at("reply")).filter(|v| !v.is_null()).unwrap_or_else(|| agent.at("result")));
        let mut detail = child_row(&cx, run, &agent, Vec::new()).fill().as_object().cloned().unwrap_or_default();
        if let Some(ask) = delegated {
            let messages = delegation_messages(&cx, run, ask);
            if let Some(first) = messages.first() {
                prompt = first.at("text").clone();
            }
            detail.put("messages", messages);
        }
        if bk_base::json::truthy(&prompt) {
            detail.insert("prompt".into(), prompt);
        }
        if bk_base::json::truthy(&result) {
            detail.insert("result".into(), result);
        }
        if !reasoning.is_empty() {
            detail.insert("reasoning".into(), Value::Array(reasoning));
        }
        if let Some(recent) = recent.filter(|recent| !recent.is_empty()) {
            detail.insert("messages".into(), Value::Array(recent));
        }
        if let Some(queued) = queued {
            detail.insert("queued".into(), Value::Array(queued));
        }
        detail.insert("log".into(), Value::Array(steps.iter().map(|step| Value::Object(step_view(step, cx.scrub))).collect()));
        Value::Object(detail)
    }
}

fn scrub_value(cx: &Context, value: &Value) -> Value {
    match value.as_str() {
        Some(text) if !text.is_empty() => cx.scrubbed(text).into(),
        _ => value.clone(),
    }
}

fn reasoning_view(cx: &Context, item: &Value) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), item.at("id").clone());
    out.insert("text".into(), clip(Some(&cx.scrubbed(item.text("text").unwrap_or_default())), 4000).unwrap_or_default().into());
    if !item.at("started").is_null() {
        out.insert("started".into(), item.at("started").clone());
    }
    if truthy_i64(item.whole("finished")).is_some() {
        out.insert("finished".into(), item.at("finished").clone());
    }
    Value::Object(out)
}

/// A called bot's turn in full: what it was asked, its steps and thinking, and what it said.
fn call_detail(cx: &Context, run: &Run, call: &Value) -> Value {
    let chat = cx.state.chat(&run.chat_id);
    let call_bot = call.text("botId");
    let messages = chat.map(|chat| chat.messages.iter().collect::<Vec<_>>()).unwrap_or_default();
    let asked = messages.iter().find(|m| m.run_id.as_deref() == Some(run.id.as_str()) && m.role == "user" && m.interim != Some(true));
    let said: Vec<&&bk_state::Message> = messages
        .iter()
        .filter(|m| m.run_id.as_deref() == Some(run.id.as_str()) && m.role == "assistant" && m.bot_id.as_deref() == call_bot && m.interim != Some(true))
        .collect();
    let reasoning: Vec<Value> = run
        .extra
        .list("reasoning")
        .iter()
        .filter(|item| item.text("botId") == call_bot && item.text("text").is_some_and(|text| !js::trim(text).is_empty()))
        .map(|item| reasoning_view(cx, item))
        .collect();
    let prompt = asked.map(|m| cx.scrubbed(m.words())).unwrap_or_default();
    let result = cx.scrubbed(&said.iter().map(|m| m.words()).collect::<Vec<_>>().join("\n\n"));
    let mut detail = call_row(cx, run, call).fill().as_object().cloned().unwrap_or_default();
    if !prompt.is_empty() {
        detail.insert("prompt".into(), clip(Some(&prompt), 4000).unwrap_or_default().into());
    }
    if !result.is_empty() {
        detail.insert("result".into(), clip(Some(&result), 8000).unwrap_or_default().into());
    }
    if !reasoning.is_empty() {
        detail.insert("reasoning".into(), Value::Array(reasoning));
    }
    let log: Vec<Value> = call_steps(run.steps.iter(), call).into_iter().map(|step| Value::Object(step_view(step, cx.scrub))).collect();
    detail.insert("log".into(), Value::Array(log));
    Value::Object(detail)
}

/// A command in full: what it runs, and what it had printed when its call let it go or since.
fn command_detail(cx: &Context, run: &Run, job: &Value) -> Value {
    let mut detail = command_row(cx, run, job).fill().as_object().cloned().unwrap_or_default();
    let printed = run
        .steps
        .iter()
        .rfind(|step| Some(step.id.as_str()) == job.text("id") && step.extra.filled("agentId") == job.filled("agentId"))
        .and_then(|step| step.output.clone());
    if let Some(command) = job.filled("command") {
        insert_some(&mut detail, "prompt", clip(Some(&cx.scrubbed(command)), 4000));
    }
    if let Some(printed) = printed.filter(|printed| !printed.is_empty()) {
        insert_some(&mut detail, "result", clip(Some(&cx.scrubbed(&printed)), 8000));
    }
    detail.insert("log".into(), Value::Array(Vec::new()));
    Value::Object(detail)
}

/// A handed-off task in full: the task as given, its own chat's steps, and its result.
fn handoff_detail(cx: &Context, run: &Run, handoff: &Value) -> Value {
    let Some(row) = handoff_row(cx, run, handoff).map(Line::fill) else { return Value::Null };
    let task = handoff.text("taskId").and_then(|id| cx.state.doc(Docs::Tasks, id)).cloned().unwrap_or(Value::Null);
    let work = active_handoff_run(cx, &task).or_else(|| last_task_run(cx, &task));
    let prompt =
        cx.scrubbed(&[task.text("title"), task.text("body")].iter().flatten().filter(|text| !text.is_empty()).copied().collect::<Vec<_>>().join("\n\n"));
    let result = scrub_value(cx, task.at("result"));
    let mut detail = row.as_object().cloned().unwrap_or_default();
    if !prompt.is_empty() {
        detail.insert("prompt".into(), clip(Some(&prompt), 4000).unwrap_or_default().into());
    }
    if let Some(text) = result.as_str().filter(|text| !text.is_empty()) {
        detail.insert("result".into(), clip(Some(text), 8000).unwrap_or_default().into());
    }
    // The steps run in the task's own chat, which this chat's people may not see: no tool text crosses over (`more` is left off).
    let log: Vec<Value> = work
        .map(|work| {
            work.steps
                .iter()
                .map(|step| {
                    let mut view = step_view(step, cx.scrub);
                    view.shift_remove("more");
                    Value::Object(view)
                })
                .collect()
        })
        .unwrap_or_default();
    detail.insert("log".into(), Value::Array(log));
    Value::Object(detail)
}

/// Records one reasoning event for a child worker (a subagent or a teammate's ask), capped per
/// worker. Gives false for an event that has no reasoning id.
pub fn record_child_reasoning(holder: &mut Value, kind: &str, data: &Value, scrub: &dyn Fn(&str) -> String) -> bool {
    let Some(reasoning_id) = data.filled("reasoningId") else { return false };
    let now = now_ms();
    let list = holder.list_mut("reasoning");
    let at = match list.iter().position(|item| item.text("id") == Some(reasoning_id)) {
        Some(at) => at,
        None => {
            for item in list.iter_mut() {
                if item.at("finished").is_null() {
                    item.put("finished", now);
                }
            }
            list.push(json!({"id": reasoning_id, "text": "", "started": now}));
            list.len() - 1
        }
    };
    let used: usize = list.iter().map(|item| js::len(item.text("text").unwrap_or_default())).sum();
    let own = js::len(list[at].text("text").unwrap_or_default());
    let room = CHILD_REASONING_CAP.saturating_sub(used - own);
    let clean = |text: &str| if text.is_empty() { String::new() } else { scrub(text) };
    if kind == "assistant.reasoning_delta" {
        let grown = format!("{}{}", list[at].text("text").unwrap_or_default(), data.text("deltaContent").unwrap_or_default());
        list[at].put("text", clean(js::head(&grown, room)));
    } else {
        if let Some(content) = data.text("content").filter(|content| !js::trim(content).is_empty()) {
            list[at].put("text", clean(js::head(content, room)));
        }
        list[at].put("finished", now);
    }
    true
}
