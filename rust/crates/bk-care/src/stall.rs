//! Names the cause of a stall in the local log (stall-watch.mjs).
//!
//! Telemetry reports a hang as a kind and a length, with no free text. This says, on this
//! computer only, what was running when the runtime stopped giving tasks their turn: a log line
//! naming the work in flight (tracked with [`track`]), the turns under way with their harness and
//! kind, the locks held, and the tracked work that ran across the stall.
//!
//! JavaScript has one event loop that stalls. Here the heartbeat ([`crate::beat`]) is late when
//! every worker of the runtime is busy. Work that holds the state or runs a build or a save for
//! too long is named in the same way: [`track`] work that ends after [`STALL_LOG_MS`] says so
//! ("[slow] ..."). What only guards JavaScript (stack samples through the inspector, the heap)
//! has no counterpart and is left out.

use std::{
    collections::BTreeMap,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Instant,
};

use bk_base::{Json, Value, js};
use bk_core::Workspace;
use bk_state::{Chat, Run};
use parking_lot::Mutex;

use crate::beat::{Beat, Listening};

/// A stall this long or longer is logged. The same as telemetry's hang.
pub const STALL_LOG_MS: f64 = 2000.0;
const RECENT: usize = 64;
const NAMES: usize = 12;

struct Running {
    label: String,
    started: Instant,
}

struct Finished {
    label: String,
    started: Instant,
    ended: Instant,
}

#[derive(Default)]
struct Book {
    running: BTreeMap<u64, Running>,
    finished: Vec<Finished>,
}

static NEXT: AtomicU64 = AtomicU64::new(1);
static BOOK: LazyLock<Mutex<Book>> = LazyLock::new(Mutex::default);
type Log = Arc<dyn Fn(&str) + Send + Sync>;

static SLOW: LazyLock<Mutex<Option<Log>>> = LazyLock::new(Mutex::default);

/// Marks a piece of work as in flight until this is dropped. `label` is a short fixed name
/// ("workspace.save", "prune.vacuum", "tool:edit"); never a message, a path or a value.
pub struct Tracked {
    id: u64,
}

pub fn track(label: &str) -> Tracked {
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    BOOK.lock().running.insert(id, Running { label: js::head(label, 80).to_owned(), started: Instant::now() });
    Tracked { id }
}

impl Drop for Tracked {
    fn drop(&mut self) {
        let ended = Instant::now();
        let finished = {
            let mut book = BOOK.lock();
            let Some(item) = book.running.remove(&self.id) else { return };
            let finished = Finished { label: item.label, started: item.started, ended };
            let took = (ended - finished.started).as_secs_f64() * 1000.0;
            let line = (took >= STALL_LOG_MS).then(|| format!("[slow] {} took {} ms", finished.label, took.round() as i64));
            book.finished.push(finished);
            if book.finished.len() > RECENT {
                book.finished.remove(0);
            }
            line
        };
        if let Some(line) = finished
            && let Some(log) = SLOW.lock().clone()
        {
            log(&line);
        }
    }
}

/// Runs `work` as tracked work.
pub fn tracked<T>(label: &str, work: impl FnOnce() -> T) -> T {
    let _done = track(label);
    work()
}

/// An item of work, as a stall names it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Item {
    pub label: String,
    pub ms: i64,
}

/// The work in flight now, oldest first.
pub fn in_flight() -> Vec<Item> {
    let now = Instant::now();
    BOOK.lock()
        .running
        .values()
        .map(|item| Item { label: item.label.clone(), ms: (now - item.started).as_secs_f64().mul_add(1000.0, 0.0).round() as i64 })
        .collect()
}

/// Tracked work that ran during [from, to] and has ended, longest first.
pub fn overlapping(from: Instant, to: Instant) -> Vec<Item> {
    let mut items: Vec<Item> = BOOK
        .lock()
        .finished
        .iter()
        .filter(|item| item.ended >= from && item.started <= to)
        .map(|item| Item { label: item.label.clone(), ms: ((item.ended - item.started).as_secs_f64() * 1000.0).round() as i64 })
        .collect();
    items.sort_by_key(|item| std::cmp::Reverse(item.ms));
    items
}

fn list(items: &[Item]) -> String {
    if items.is_empty() {
        return "none".into();
    }
    let mut shown: Vec<String> = items.iter().take(NAMES).map(|item| format!("{} ({} ms)", item.label, item.ms)).collect();
    if items.len() > NAMES {
        shown.push(format!("+{} more", items.len() - NAMES));
    }
    shown.join(", ")
}

/// What the stall line says of a turn.
#[derive(Clone, Debug, PartialEq)]
pub struct TurnLine {
    pub chat: String,
    pub harness: String,
    pub kind: String,
    pub ms: i64,
}

/// What was going on when a stall began.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Context {
    pub turns: Vec<TurnLine>,
    pub locks: Vec<String>,
}

/// What the process used since the last beat.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Resources {
    pub cpu_ms: Option<i64>,
    pub rss_mb: Option<i64>,
}

/// The line for one stall.
pub fn stall_line(ms: f64, before: &[Item], during: &[Item], context: &Context, resources: Option<Resources>) -> String {
    let turns: Vec<Item> = context.turns.iter().map(|turn| Item { label: format!("{} {} on {}", turn.kind, turn.chat, turn.harness), ms: turn.ms }).collect();
    let mut parts = vec![
        format!("[stall] event loop blocked {} ms", js::round(ms) as i64),
        format!("in flight: {}", list(before)),
        format!("ran across it: {}", list(during)),
        format!("turns: {}", list(&turns)),
        format!("locks: {}", if context.locks.is_empty() { "none".to_owned() } else { context.locks.join(", ") }),
    ];
    if let Some(resources) = resources {
        if let Some(cpu) = resources.cpu_ms {
            parts.push(format!("process CPU since last beat: {cpu} ms"));
        }
        if let Some(rss) = resources.rss_mb {
            parts.push(format!("RSS: {rss} MB"));
        }
    }
    parts.join("; ")
}

fn turn_kind(run: &Run, chat: Option<&Chat>) -> &'static str {
    let set = |value: Value| bk_base::json::truthy(&value);
    if !run.field("taskId").is_null() || chat.is_some_and(|chat| chat.task_id.is_some()) {
        "task"
    } else if !run.field("scheduleId").is_null() {
        "routine"
    } else if !run.field("panelId").is_null() {
        "panel"
    } else if !run.field("workflowRunId").is_null() || chat.is_some_and(|chat| chat.workflow_id.is_some()) {
        "workflow"
    } else if set(run.field("reaction")) {
        "reaction"
    } else if set(run.field("proactive")) {
        "proactive"
    } else if chat.is_some_and(|chat| set(chat.field("helper"))) {
        "helper"
    } else {
        "chat"
    }
}

/// A named lock that is held while this is: the places only one thing may be in at a time, so a
/// stall can say who held them.
pub struct Held {
    name: String,
}

static LOCKS: LazyLock<Mutex<Vec<String>>> = LazyLock::new(Mutex::default);

/// Says that a lock is held ("workspace", "chat 1a2b3c4d") until the guard is dropped.
pub fn holding(name: &str) -> Held {
    LOCKS.lock().push(name.to_owned());
    Held { name: name.to_owned() }
}

impl Drop for Held {
    fn drop(&mut self) {
        let mut locks = LOCKS.lock();
        if let Some(at) = locks.iter().position(|held| *held == self.name) {
            locks.remove(at);
        }
    }
}

/// The turns under way in a workspace and the locks held, for the stall line.
pub fn describe_workspace(ws: &Workspace, at: i64) -> Context {
    let state = ws.read();
    let turns = ws
        .active
        .all()
        .iter()
        .map(|turn| {
            let (run, chat) = (state.run(&turn.run_id), state.chat(&turn.chat_id));
            let harness = run
                .and_then(|run| run.model.as_ref().map(|model| model.at("harness")).and_then(|harness| harness.as_str().map(str::to_owned)))
                .or_else(|| chat.and_then(|chat| chat.session_provider.clone()))
                .unwrap_or_else(|| "default".into());
            TurnLine {
                chat: js::head(&turn.chat_id, 8).to_owned(),
                harness,
                kind: run.map_or("chat", |run| turn_kind(run, chat)).to_owned(),
                ms: run.map_or(0, |run| (at - run.time).max(0)),
            }
        })
        .collect();
    drop(state);
    Context { turns, locks: LOCKS.lock().clone() }
}

/// What a stall's context is asked of.
pub type Describe = Arc<dyn Fn() -> Context + Send + Sync>;

/// Watching for stalls. Stops when dropped.
pub struct StallWatch {
    _listening: Listening,
}

/// Starts watching. `describe` gives what was going on; `log` gets each line.
pub fn start_stall_watch(beat: &Beat, threshold_ms: f64, describe: Describe, log: Arc<dyn Fn(&str) + Send + Sync>) -> StallWatch {
    *SLOW.lock() = Some(log.clone());
    struct State {
        last: Instant,
        before: Vec<Item>,
        context: Context,
        cpu: Option<i64>,
    }
    let state = Mutex::new(State { last: Instant::now(), before: in_flight(), context: describe(), cpu: process_cpu_ms() });
    let listening = beat.listen(move |tick| {
        let mut state = state.lock();
        let now = Instant::now();
        let late = tick.late.as_secs_f64() * 1000.0;
        let cpu = process_cpu_ms();
        if late >= threshold_ms {
            let resources = Resources { cpu_ms: state.cpu.zip(cpu).map(|(before, now)| now - before), rss_mb: resident_mb() };
            log(&stall_line(late, &state.before, &overlapping(state.last, now), &state.context, Some(resources)));
        }
        state.last = now;
        state.cpu = cpu;
        state.before = in_flight();
        state.context = describe();
    });
    StallWatch { _listening: listening }
}

impl Drop for StallWatch {
    fn drop(&mut self) {
        *SLOW.lock() = None;
    }
}

/// The CPU time this process has used, where the system tells (Linux): in ticks of 10 ms.
fn process_cpu_ms() -> Option<i64> {
    if !cfg!(target_os = "linux") {
        return None;
    }
    let stat = std::fs::read_to_string("/proc/self/stat").ok()?;
    // The program's name may hold spaces and brackets: the fields count from the last bracket.
    let fields: Vec<&str> = stat[stat.rfind(')')? + 1..].split_whitespace().collect();
    let (user, system) = (fields.get(11)?.parse::<i64>().ok()?, fields.get(12)?.parse::<i64>().ok()?);
    Some((user + system) * 10)
}

/// The memory this process holds, where the system tells (Linux).
fn resident_mb() -> Option<i64> {
    let statm = std::fs::read_to_string("/proc/self/statm").ok()?;
    Some(statm.split_whitespace().nth(1)?.parse::<i64>().ok()? * 4096 / 1_000_000)
}
