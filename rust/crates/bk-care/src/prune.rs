//! Keeping the workspace from growing without end: trimming or deleting old runs, the statistics
//! that go with it, and the automatic prune (workspace-prune.mjs).
//!
//! A prune plans which runs are old enough and not protected, writes a gzip archive of what it
//! will change, and only then changes the state, a few runs at a time. The scan, the sizing and the
//! archive run on a blocking thread from clones of the runs (their steps are read from the
//! database as they are needed), so turns go on while it works. When it is stopped halfway the
//! archive has all of the planned runs, and the next prune takes the ones that are still there.
//!
//! A full `VACUUM` rewrites the whole database and blocks every write for its length, so it runs
//! only when a person asked for the prune and the free space is worth it; that `VACUUM` also turns
//! on incremental auto-vacuum, after which any prune hands space back in small slices.

use std::{
    collections::{HashMap, HashSet},
    fs::{self, OpenOptions},
    io::Write,
    path::{Path, PathBuf},
    sync::Arc,
    time::{Duration, Instant},
};

use bk_base::{Json, JsonMut, Map, Result, Value, js, json::whole, refuse};
use bk_core::{Event, Listening, QUEUES, Workspace};
use bk_state::{Doc, Docs, Rows, Run, State, Step, Store};
use flate2::{Compression, write::GzEncoder};
use parking_lot::Mutex;
use serde_json::json;
use tokio::task::{JoinHandle, spawn_blocking};

use crate::{
    files,
    stall::{self, track, tracked},
};

/// What a prune does to a run it takes.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Mode {
    /// Keeps the run and drops what its steps carried.
    Trim,
    /// Takes the run away.
    Delete,
}

impl Mode {
    /// The two names a person may choose, in the order they are offered.
    pub const NAMES: [&'static str; 2] = ["trim", "delete"];

    pub fn name(self) -> &'static str {
        match self {
            Self::Trim => "trim",
            Self::Delete => "delete",
        }
    }

    fn of(name: &str) -> Option<Self> {
        match name {
            "trim" => Some(Self::Trim),
            "delete" => Some(Self::Delete),
            _ => None,
        }
    }
}

pub const DEFAULT_KEEP_DAYS: i64 = 30;
pub const DEFAULT_KEEP_RUNS: i64 = 200;
pub const MIN_KEEP_DAYS: i64 = 1;
pub const MAX_KEEP_DAYS: i64 = 3650;
pub const MIN_KEEP_RUNS: i64 = 0;
pub const MAX_KEEP_RUNS: i64 = 100_000;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;
/// A person's prune runs a full VACUUM only when at least this much of the database is free...
pub const VACUUM_MIN_FREE_BYTES: i64 = 64 * 1024 * 1024;
/// ...and at least this share of it.
pub const VACUUM_MIN_FREE_RATIO: f64 = 0.1;
/// Pages handed back per incremental-vacuum slice (4 KiB pages: 8 MiB).
pub const INCREMENTAL_VACUUM_PAGES: i64 = 2048;
/// The automatic prune waits this long after the program is ready, and then for no turn to be running.
pub const AUTO_PRUNE_DELAY: Duration = Duration::from_secs(3 * 60);
/// How often the automatic prune looks for a quiet moment, and how often it runs.
pub const AUTO_PRUNE_POLL: Duration = Duration::from_secs(30);
pub const AUTO_PRUNE_EVERY: Duration = Duration::from_secs(24 * 60 * 60);
/// Cache-window rows removed per statement.
const CACHE_BATCH: i64 = 500;

/// The workspace's database.
const DB_FILE: &str = "workspace.db";
/// Keys a trimmed step keeps.
const KEPT: [&str; 10] = ["id", "name", "source", "label", "status", "started", "finished", "agentId", "botId", "background"];

/// What a prune was asked to do.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Options {
    pub keep_days: i64,
    pub keep_runs: i64,
    pub mode: Mode,
    pub dry_run: bool,
}

/// Validates the arguments of a prune. `defaults` is the person's `workspacePrune` preference.
pub fn parse_prune_options(options: Option<&Value>, defaults: &Value) -> Result<Options> {
    let empty = Map::new();
    let options = match options {
        None => &empty,
        Some(Value::Object(map)) => map,
        Some(_) => refuse!("Invalid prune options."),
    };
    let keep_days = match options.get("keepDays") {
        Some(value) => value,
        None if defaults.at("keepDays").is_null() => &Value::from(DEFAULT_KEEP_DAYS),
        None => defaults.at("keepDays"),
    };
    let Some(keep_days) = whole(keep_days).filter(|days| keep_days.is_number() && (MIN_KEEP_DAYS..=MAX_KEEP_DAYS).contains(days)) else {
        refuse!("keepDays must be a whole number from {MIN_KEEP_DAYS} to {MAX_KEEP_DAYS}.");
    };
    let keep_runs = options.get("keepRuns").cloned().unwrap_or_else(|| Value::from(DEFAULT_KEEP_RUNS));
    let Some(keep_runs) = whole(&keep_runs).filter(|runs| keep_runs.is_number() && (MIN_KEEP_RUNS..=MAX_KEEP_RUNS).contains(runs)) else {
        refuse!("keepRuns must be a whole number from {MIN_KEEP_RUNS} to {MAX_KEEP_RUNS}.");
    };
    let mode = match options.get("mode") {
        Some(value) => value,
        None if defaults.at("mode").is_null() => &Value::from("trim"),
        None => defaults.at("mode"),
    };
    let Some(mode) = mode.as_str().and_then(Mode::of) else { refuse!("mode must be 'trim' or 'delete'.") };
    let dry_run = match options.get("dryRun") {
        None => false,
        Some(Value::Bool(yes)) => *yes,
        Some(_) => refuse!("dryRun must be true or false."),
    };
    Ok(Options { keep_days, keep_runs, mode, dry_run })
}

/// A step with only what a chat's timeline needs to draw it.
pub fn trim_step(step: &Value) -> Value {
    match step {
        Value::Object(map) => Value::Object(KEPT.iter().filter_map(|key| map.get(*key).map(|value| ((*key).to_owned(), value.clone()))).collect()),
        Value::Array(_) => Value::Object(Map::new()),
        _ => step.clone(),
    }
}

/// True when a step carries anything `trim_step` would remove.
fn has_payload(step: &Value) -> bool {
    match step {
        Value::Object(map) => map.keys().any(|key| !KEPT.contains(&key.as_str())),
        Value::Array(items) => !items.is_empty(),
        _ => false,
    }
}

/// Trims a step and says what was dropped from it.
fn trimmed_step(step: &Value) -> (Value, Value) {
    let kept = trim_step(step);
    let mut dropped = Map::new();
    for key in ["id", "name"] {
        if let Some(value) = step.get(key) {
            dropped.insert(key.into(), value.clone());
        }
    }
    if let Some(map) = step.as_object() {
        for (key, value) in map {
            if kept.get(key).is_none() {
                dropped.insert(key.clone(), value.clone());
            }
        }
    }
    (kept, Value::Object(dropped))
}

/// Trims the steps of a list that carry a payload: what they became and what was dropped.
fn trim_steps(steps: &[Value]) -> Option<(Vec<Value>, Vec<Value>)> {
    if !steps.iter().any(has_payload) {
        return None;
    }
    let mut dropped = Vec::new();
    let kept = steps
        .iter()
        .map(|step| {
            if !has_payload(step) {
                return step.clone();
            }
            let (kept, gone) = trimmed_step(step);
            dropped.push(gone);
            kept
        })
        .collect();
    Some((kept, dropped))
}

/// The trimmed copy of a run and what was removed from it, or `None` when it has nothing left to
/// trim. Keeps the run's identity, times, usage and the names of its steps; drops their payloads,
/// the teamwork replies, the agents' prompts and results, the reasoning and the recovery notes.
pub fn trim_run(run: &Value) -> Option<(Value, Value)> {
    let source = run.as_object()?;
    let mut changed = false;
    let mut removed = Map::new();
    for key in ["id", "chatId", "time"] {
        if let Some(value) = source.get(key) {
            removed.insert(key.into(), value.clone());
        }
    }
    let mut next = source.clone();

    if let Some((kept, dropped)) = source.get("steps").and_then(Value::as_array).and_then(|steps| trim_steps(steps)) {
        changed = true;
        next.insert("steps".into(), Value::Array(kept));
        removed.insert("steps".into(), Value::Array(dropped));
    }

    if let Some(asks) = source.get("teamwork").and_then(Value::as_array).filter(|asks| !asks.is_empty()) {
        let mut any = false;
        let mut gone = Vec::new();
        let kept: Vec<Value> = asks
            .iter()
            .map(|ask| {
                let Value::Object(map) = ask else { return ask.clone() };
                let mut next_ask = map.clone();
                let mut dropped = Map::new();
                if let Some(id) = map.get("id") {
                    dropped.insert("id".into(), id.clone());
                }
                let mut ask_changed = false;
                if let Some((kept, steps)) = map.get("steps").and_then(Value::as_array).and_then(|steps| trim_steps(steps)) {
                    ask_changed = true;
                    next_ask.insert("steps".into(), Value::Array(kept));
                    dropped.insert("steps".into(), Value::Array(steps));
                }
                if let Some(reply) = map.get("reply") {
                    ask_changed = true;
                    dropped.insert("reply".into(), reply.clone());
                    next_ask.shift_remove("reply");
                }
                if !ask_changed {
                    return ask.clone();
                }
                any = true;
                gone.push(Value::Object(dropped));
                Value::Object(next_ask)
            })
            .collect();
        if any {
            changed = true;
            next.insert("teamwork".into(), Value::Array(kept));
            removed.insert("teamwork".into(), Value::Array(gone));
        }
    }

    let heavy = |agent: &Value| agent.get("prompt").is_some() || agent.get("result").is_some();
    if let Some(agents) = source.get("agents").and_then(Value::as_array).filter(|agents| agents.iter().any(heavy)) {
        let mut gone = Vec::new();
        let kept: Vec<Value> = agents
            .iter()
            .map(|agent| {
                let Value::Object(map) = agent else { return agent.clone() };
                if !heavy(agent) {
                    return agent.clone();
                }
                changed = true;
                let mut next_agent = map.clone();
                let mut dropped = Map::new();
                if let Some(id) = map.get("id") {
                    dropped.insert("id".into(), id.clone());
                }
                for key in ["prompt", "result"] {
                    if let Some(value) = map.get(key) {
                        dropped.insert(key.into(), value.clone());
                        next_agent.shift_remove(key);
                    }
                }
                gone.push(Value::Object(dropped));
                Value::Object(next_agent)
            })
            .collect();
        next.insert("agents".into(), Value::Array(kept));
        if !gone.is_empty() {
            removed.insert("agents".into(), Value::Array(gone));
        }
    }

    if let Some(reasoning) = source.get("reasoning").filter(|reasoning| reasoning.as_array().is_some_and(|list| !list.is_empty())) {
        changed = true;
        removed.insert("reasoning".into(), reasoning.clone());
        next.shift_remove("reasoning");
    }

    if let Some(recovery) = source.get("recovery") {
        changed = true;
        removed.insert("recovery".into(), recovery.clone());
        next.shift_remove("recovery");
    }

    changed.then(|| (Value::Object(next), Value::Object(removed)))
}

/// A run's time for ranking and cutoffs: when it finished, else when it started, else 0.
fn run_timestamp(run: &Run) -> f64 {
    let number = |key: &str| run.extra.get(key).and_then(Value::as_f64);
    if let Some(finished) = run.finished {
        return finished as f64;
    }
    if let Some(finished) = number("finished") {
        return finished;
    }
    if run.time != 0 {
        return run.time as f64;
    }
    number("time").unwrap_or(0.0)
}

/// What else keeps a run: the Inbox's requests that wait for a turn.
pub trait Keeps: Send + Sync {
    /// The runs of turns the Inbox keeps waiting. Asked with the state held.
    fn waiting_turns(&self, _state: &State) -> Vec<String> {
        Vec::new()
    }
}

/// A host that keeps nothing besides what the workspace itself holds.
pub struct NoKeeps;

impl Keeps for NoKeeps {}

/// The runs and chats a prune must leave alone.
#[derive(Debug, Default)]
pub struct Protection {
    pub ids: HashSet<String>,
    pub chats: HashSet<String>,
}

fn queued_chats(state: &State) -> impl Iterator<Item = &String> {
    state
        .key(QUEUES)
        .as_object()
        .into_iter()
        .flat_map(|queues| queues.iter().filter(|(_, list)| list.as_array().is_some_and(|list| !list.is_empty())).map(|(chat, _)| chat))
}

/// Collects the runs and chats that must never be pruned:
/// - runs that are Working or Queued, or belong to a chat with a turn, a waiting message, a card
///   that waits for an answer, a task that is not done or a workflow that runs
/// - the newest run of every chat
/// - the runs that tasks, workflows, panels, helper work, the Inbox and widgets refer to
pub fn protected_run_ids(ws: &Workspace, state: &State, keeps: &dyn Keeps) -> Protection {
    let mut ids: HashSet<String> = keeps.waiting_turns(state).into_iter().collect();
    let mut chats: HashSet<String> = HashSet::new();
    for chat in state.chats() {
        for child in chat.extra.list("childWork") {
            if let Some(run) = child.text("runId") {
                ids.insert(run.to_owned());
            }
        }
    }
    for turn in ws.active.all() {
        chats.insert(turn.chat_id.clone());
        if !turn.run_id.is_empty() {
            ids.insert(turn.run_id.clone());
        }
    }
    chats.extend(queued_chats(state).cloned());
    for view in ws.asks.views() {
        if let Some(chat) = view.text("chatId").filter(|chat| !chat.is_empty()) {
            chats.insert(chat.to_owned());
        }
        if let Some(run) = view.text("runId").filter(|run| !run.is_empty()) {
            ids.insert(run.to_owned());
        }
    }
    for task in state.docs(Docs::Tasks) {
        if let Some(run) = task.filled("runId") {
            ids.insert(run.to_owned());
        }
        if let Some(chat) = task.filled("chatId")
            && !matches!(task.text("status"), Some("done" | "archived"))
        {
            chats.insert(chat.to_owned());
        }
    }
    for flow in state.docs(Docs::WorkflowRuns) {
        let active = matches!(flow.text("status"), Some("running" | "waiting_approval"));
        if let Some(run) = flow.filled("runId") {
            ids.insert(run.to_owned());
        }
        for step in flow.object("steps").into_iter().flat_map(|steps| steps.values()) {
            if let Some(run) = step.filled("runId") {
                ids.insert(run.to_owned());
            }
            let output = step.at("outputs").at("runId");
            if bk_base::json::truthy(output) {
                ids.insert(js::string(output));
            }
            if active && let Some(chat) = step.filled("chatId") {
                chats.insert(chat.to_owned());
            }
        }
    }
    for panel in state.docs(Docs::Panels) {
        if let Some(run) = panel.at("lastCheck").filled("runId") {
            ids.insert(run.to_owned());
        }
    }
    let mut newest: HashMap<&str, (&str, f64)> = HashMap::new();
    for run in state.runs() {
        if run.id.is_empty() {
            continue;
        }
        // Not `field`: that copies the cards, and everyone waits for the copies of thousands of turns.
        let widget = run.extra.list("cards").iter().any(|card| js::to_number(card.at("widget").at("revision")) > 0.0);
        if matches!(run.status.as_str(), "Working" | "Queued") || chats.contains(&run.chat_id) || widget {
            ids.insert(run.id.clone());
        }
        if !run.chat_id.is_empty() {
            let at = run_timestamp(run);
            if newest.get(run.chat_id.as_str()).is_none_or(|(_, before)| at > *before) {
                newest.insert(&run.chat_id, (&run.id, at));
            }
        }
    }
    ids.extend(newest.values().map(|(id, _)| (*id).to_owned()));
    Protection { ids, chats }
}

/// True when no turn runs and no message waits: a quiet moment for maintenance.
pub fn workspace_idle(ws: &Workspace) -> bool {
    ws.active.is_empty() && queued_chats(&ws.read()).next().is_none()
}

/// Waits for the first check that finds the workspace idle (or for `max_wait` to pass, when there
/// is one). False when the workspace is closing. Checks every `poll`.
pub async fn when_idle(ws: &Workspace, poll: Duration, max_wait: Option<Duration>) -> bool {
    let started = Instant::now();
    loop {
        if ws.is_closing() {
            return false;
        }
        if workspace_idle(ws) || max_wait.is_some_and(|wait| started.elapsed() >= wait) {
            return true;
        }
        tokio::select! {
            () = tokio::time::sleep(poll) => {}
            () = ws.closing().cancelled() => return false,
        }
    }
}

/// The bytes of the store on disk, with its write-ahead log. `None` when there is no file.
fn store_bytes(dir: &Path) -> Option<i64> {
    let file = dir.join(DB_FILE);
    let size = fs::metadata(&file).ok()?.len();
    let wal = fs::metadata(dir.join(format!("{}-wal", DB_FILE))).map_or(0, |meta| meta.len());
    Some(i64::try_from(size + wal).unwrap_or(i64::MAX))
}

/// How big the workspace is and what is in it, without changing anything.
pub fn compute_workspace_stats(ws: &Workspace) -> Value {
    let (stamps, run_ids, chat_count) = {
        let state = ws.read();
        let stamps: Vec<f64> = state.runs().iter().map(run_timestamp).collect();
        let ids: HashSet<String> = state.runs().iter().map(|run| run.id.clone()).collect();
        (stamps, ids, state.chats().len())
    };
    let queried =
        |sql: &str| ws.store().query_long(sql, &[]).ok().and_then(|rows| rows.first().and_then(|row| row.first().cloned())).and_then(|value| value.as_i64());
    let runs_bytes = match (
        queried("SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB))), 0) FROM runs"),
        queried(
            "SELECT COALESCE(SUM(LENGTH(CAST(data AS BLOB)) + COALESCE(LENGTH(CAST(input AS BLOB)), 0) + COALESCE(LENGTH(CAST(output AS BLOB)), 0)), 0) FROM run_steps",
        ),
    ) {
        (Some(runs), Some(steps)) => runs + steps,
        _ => 0,
    };
    let bytes = store_bytes(ws.dir()).unwrap_or(0);
    let mut oldest: Option<f64> = None;
    let mut newest: Option<f64> = None;
    for at in stamps.iter().copied().filter(|at| *at > 0.0) {
        oldest = Some(oldest.map_or(at, |old| old.min(at)));
        newest = Some(newest.map_or(at, |new| new.max(at)));
    }
    let trimmed = ws
        .store()
        .query_long(
            "SELECT run_id, MAX(heavy) FROM (SELECT run_id, (input IS NOT NULL OR output IS NOT NULL OR \
             CASE WHEN json_valid(data) THEN EXISTS (SELECT 1 FROM json_each(run_steps.data) WHERE key NOT IN \
             ('id','name','source','label','status','started','finished','agentId','botId','background')) ELSE 0 END) AS heavy FROM run_steps) GROUP BY run_id",
            &[],
        )
        .map(|rows| rows.iter().filter(|row| row[1].as_i64() == Some(0) && row[0].as_str().is_some_and(|id| run_ids.contains(id))).count())
        .unwrap_or(0);
    let number = |at: Option<f64>| at.map_or(Value::Null, bk_base::json::number);
    json!({
        "bytes": bytes,
        "runsBytes": runs_bytes,
        "runCount": stamps.len(),
        "chatCount": chat_count,
        "trimmedRuns": trimmed,
        "oldestRunAt": number(oldest),
        "newestRunAt": number(newest),
        "archiveDir": ws.dir().join("archive").to_string_lossy(),
    })
}

/// `YYYYMMDD-HHMMSS-mmm`, in UTC, for an archive's name.
fn archive_stamp(now: i64) -> String {
    let iso = bk_base::time::iso(now);
    let part = |from: usize, to: usize| iso.get(from..to).unwrap_or("");
    format!("{}{}{}-{}{}{}-{}", part(0, 4), part(5, 7), part(8, 10), part(11, 13), part(14, 16), part(17, 19), part(20, 23))
}

/// `workspace-runs-<stamp>.json.gz`, or with `-2`, `-3`... when two prunes share a millisecond.
fn free_archive_path(dir: &Path, stamp: &str) -> PathBuf {
    (1..)
        .map(|n| dir.join(format!("workspace-runs-{stamp}{}.json.gz", if n > 1 { format!("-{n}") } else { String::new() })))
        .find(|path| !path.exists())
        .unwrap_or_default()
}

/// A run as JSON, steps and their payloads included.
pub fn whole_run(run: &Run) -> Value {
    let mut map = run.to_map();
    map.shift_remove("steps");
    map.insert("steps".into(), Value::Array(run.steps.iter().map(|step| Value::Object(step.to_map())).collect()));
    Value::Object(map)
}

/// A run from the JSON `whole_run` gives.
pub fn run_from_json(value: Value) -> Run {
    let Value::Object(mut map) = value else { return Run::default() };
    let steps = map.shift_remove("steps");
    let mut run = Run::from_map(map);
    if let Some(Value::Array(items)) = steps {
        run.steps =
            Rows::from(items.into_iter().map(|item| if let Value::Object(map) = item { Step::from_map(map) } else { Step::default() }).collect::<Vec<_>>());
    }
    run
}

/// So many runs are looked at, and changed, while the state is held: everyone waits for it.
const AT_ONCE: usize = 64;
/// And no more than so much text of theirs, for each of them is read, replaced and saved whole. Turns with many tools and
/// helpers have megabytes.
const TEXT_AT_ONCE: i64 = 4 * 1024 * 1024;

/// What tells a run that changed from one that didn't: any change of it or of one of its steps gives another.
/// No step is read for it, for it is asked while everyone waits.
#[derive(Debug, PartialEq, Eq)]
struct Print {
    rest: Vec<u8>,
    steps: u64,
}

impl Print {
    fn of(run: &Run) -> Self {
        use sha2::{Digest, Sha256};
        Self { rest: Sha256::digest(js::stringify(&Value::Object(run.to_map())).as_bytes()).to_vec(), steps: run.steps.version() }
    }
}

/// What one run came to in a prune.
struct Entry {
    id: String,
    /// What the run, steps and all, was when it was planned and archived: a run that is not that now is left alone.
    print: Print,
    /// How much text the run is.
    whole: i64,
    /// How much of it goes.
    bytes: i64,
    replacement: Option<Run>,
}

/// The entries in their order, a few at a time: as many as may be changed while everyone waits. One that is larger alone
/// comes by itself.
fn few_at_a_time(mut left: &[Entry]) -> impl Iterator<Item = &[Entry]> {
    std::iter::from_fn(move || {
        let mut text = 0;
        let fits = |entry: &&Entry| {
            text += entry.whole;
            text <= TEXT_AT_ONCE
        };
        let few = left.iter().take(AT_ONCE).take_while(fits).count().max(1).min(left.len());
        let (now, later) = left.split_at(few);
        left = later;
        (!now.is_empty()).then_some(now)
    })
}

/// What the scan and the archive found.
#[derive(Default)]
struct Outcome {
    entries: Vec<Entry>,
    removed_bytes: i64,
    archived: usize,
}

fn json_bytes(value: &Value) -> i64 {
    i64::try_from(js::stringify(value).len()).unwrap_or(i64::MAX)
}

/// Where a prune is, for whoever watches it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    /// The runs to change are chosen.
    Planned,
    /// The archive is on disk. Nothing has changed yet.
    Archived,
    /// A few of the runs were changed. This comes after each few.
    Changed,
    /// The state was changed (and is on its way to the disk).
    Applied,
    /// The change is in the database.
    Saved,
    /// The freed space was handed back.
    Compacted,
}

/// How a prune is run.
#[derive(Clone, Copy, Debug)]
pub struct Extra {
    pub now: i64,
    pub compact: Compact,
    /// Gives up when a turn has started since the prune was asked for (the automatic prune).
    pub idle_only: bool,
}

impl Extra {
    /// What a person's prune is run with.
    pub fn asked() -> Self {
        Self { now: bk_base::now_ms(), compact: Compact::Auto, idle_only: false }
    }
}

/// How freed space goes back to the disk.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Compact {
    /// A person asked: a full VACUUM when it is worth it.
    Auto,
    /// The automatic prune: incremental only, never a full VACUUM.
    Light,
}

type Watch = Arc<dyn Fn(Phase) + Send + Sync>;

/// Prunes one workspace. One prune at a time.
pub struct Pruner {
    ws: Arc<Workspace>,
    keeps: Arc<dyn Keeps>,
    lock: tokio::sync::Mutex<()>,
    watch: Mutex<Option<Watch>>,
}

impl Pruner {
    pub fn new(ws: &Arc<Workspace>, keeps: Arc<dyn Keeps>) -> Arc<Self> {
        Arc::new(Self { ws: ws.clone(), keeps, lock: tokio::sync::Mutex::new(()), watch: Mutex::new(None) })
    }

    /// Tells `watch` each time a prune gets as far as a [`Phase`].
    pub fn watching(&self, watch: impl Fn(Phase) + Send + Sync + 'static) {
        *self.watch.lock() = Some(Arc::new(watch));
    }

    fn at(&self, phase: Phase) {
        let watch = self.watch.lock().clone();
        if let Some(watch) = watch {
            watch(phase);
        }
    }

    /// Storage statistics of the workspace.
    pub fn stats(&self) -> Value {
        tracked("workspace.stats", || compute_workspace_stats(&self.ws))
    }

    /// Prunes (or, with `dryRun`, only says what a prune would do). `None` when `idle_only` and a
    /// turn has started. Never two at once: the next waits for the one before.
    pub async fn prune(&self, options: Option<&Value>, extra: Extra) -> Result<Option<Value>> {
        let _turn = self.lock.lock().await;
        if extra.idle_only && !workspace_idle(&self.ws) {
            return Ok(None);
        }
        let defaults = self.ws.read().settings().at("workspacePrune").clone();
        let options = parse_prune_options(options, &defaults)?;
        let _done = track(if options.dry_run { "prune.preview" } else { "prune" });
        self.run(options, extra).await
    }

    /// The automatic prune: when `settings.workspacePrune.auto` is on, nothing is closing and the
    /// workspace is idle.
    pub async fn auto(&self) -> Result<Option<Value>> {
        let pref = self.ws.read().settings().at("workspacePrune").clone();
        if pref.at("auto").as_bool() != Some(true) || self.ws.is_closing() || !workspace_idle(&self.ws) {
            return Ok(None);
        }
        let mut options = Map::new();
        for key in ["keepDays", "mode"] {
            if !pref.at(key).is_null() {
                options.insert(key.into(), pref.at(key).clone());
            }
        }
        options.insert("dryRun".into(), Value::Bool(false));
        self.prune(Some(&Value::Object(options)), Extra { now: bk_base::now_ms(), compact: Compact::Light, idle_only: true }).await
    }

    async fn run(&self, options: Options, extra: Extra) -> Result<Option<Value>> {
        let Options { keep_days, keep_runs, mode, dry_run } = options;
        let Extra { now, compact, idle_only } = extra;
        let dir = self.ws.dir().to_path_buf();
        let cutoff = now - keep_days * DAY_MS;
        let cutoff_at = cutoff as f64;

        let state = self.ws.snapshot();
        let protected = protected_run_ids(&self.ws, &state, &*self.keeps).ids;
        let before = store_bytes(&dir).unwrap_or(0);

        // The newest `keep_runs` runs by time, ties kept in list order (newest first).
        let mut ranked: Vec<&Run> = state.runs().iter().collect();
        ranked.sort_by(|a, b| run_timestamp(b).total_cmp(&run_timestamp(a)));
        let newest: HashSet<&str> = ranked.iter().take(usize::try_from(keep_runs).unwrap_or(0)).map(|run| run.id.as_str()).collect();
        let goes = |run: &&Run| !run.id.is_empty() && !protected.contains(&run.id) && !newest.contains(run.id.as_str()) && run_timestamp(run) < cutoff_at;
        let plan: HashSet<String> = state.runs().iter().filter(goes).map(|run| run.id.clone()).collect();
        self.at(Phase::Planned);

        let stamp = archive_stamp(now);
        let archive_dir = dir.join("archive");
        let writing = !dry_run && !plan.is_empty();
        let header = json!({"version": 1, "createdAt": now, "mode": mode.name(), "keepDays": keep_days, "keepRuns": keep_runs, "cutoff": cutoff});
        let archive = writing.then(|| (archive_dir.clone(), stamp.clone(), js::stringify(&header)));
        let scanned = spawn_blocking(move || scan(&state, &plan, mode, archive)).await.map_err(|error| bk_base::Error::new(error.to_string()))??;
        let (outcome, archive_path) = scanned;
        let affected = outcome.entries.len();

        if dry_run || plan_empty(&outcome, writing) {
            let after = (before - outcome.removed_bytes).max(0);
            let path = (dry_run && affected > 0).then(|| archive_dir.join(format!("workspace-runs-{stamp}.json.gz")));
            return Ok(Some(summary(&options, before, after, count(&outcome, Mode::Trim, mode), count(&outcome, Mode::Delete, mode), path.as_deref(), None)));
        }
        self.at(Phase::Archived);

        if outcome.archived == 0 {
            // Every eligible run was already trimmed: no empty archive is left behind.
            if let Some(path) = &archive_path {
                let _ = fs::remove_file(path);
            }
        }
        if affected == 0 {
            return Ok(Some(summary(&options, before, before, 0, 0, None, None)));
        }
        let archive_path = archive_path.filter(|_| outcome.archived > 0);

        // Runs that started or changed while the archive was written are kept as they are now: only
        // the runs planned above are replaced or removed, by id.
        if idle_only && !workspace_idle(&self.ws) {
            if let Some(path) = &archive_path {
                let _ = fs::remove_file(path);
            }
            return Ok(None);
        }
        let mut changed = HashSet::new();
        for some in few_at_a_time(&outcome.entries) {
            {
                let _held = stall::holding("workspace");
                changed.extend(tracked("prune.apply", || self.apply(some, mode, cutoff_at)));
            }
            self.at(Phase::Changed);
            tokio::task::yield_now().await;
        }
        self.at(Phase::Applied);
        tracked_flush(self.ws.store()).await?;
        self.at(Phase::Saved);

        if mode == Mode::Delete {
            loop {
                let store = self.ws.store().clone();
                let removed = spawn_blocking(move || {
                    tracked("prune.cacheWindows", || {
                        store.with_long(|connection| {
                            connection.execute(
                                "DELETE FROM cache_windows WHERE rowid IN (SELECT rowid FROM cache_windows WHERE at < ?1 ORDER BY at LIMIT ?2)",
                                (cutoff, CACHE_BATCH),
                            )
                        })
                    })
                })
                .await
                .map_err(|error| bk_base::Error::new(error.to_string()))??;
                if i64::try_from(removed).ok() != Some(CACHE_BATCH) || self.ws.is_closing() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        }

        let vacuum = compact_store(self.ws.store(), compact, &self.ws).await;
        self.at(Phase::Compacted);
        // When the file was not compacted, the freed pages stay in it for new writes to reuse: report
        // the space freed inside the store (as the dry run does), not the unchanged file size.
        let applied: i64 = outcome.entries.iter().filter(|entry| changed.contains(&entry.id)).map(|entry| entry.bytes).sum();
        let estimate = (before - applied).max(0);
        let on_disk = vacuum.as_ref().filter(|vacuum| vacuum.at("freedBytes").as_i64().unwrap_or(0) > 0).and_then(|_| store_bytes(&dir));
        let after = match on_disk {
            Some(bytes) if bytes < before => bytes,
            _ => estimate,
        };
        let of = |which: Mode| if which == mode { changed.len() } else { 0 };
        Ok(Some(summary(&options, before, after, of(Mode::Trim), of(Mode::Delete), archive_path.as_deref(), vacuum)))
    }

    /// Replaces or removes those of the planned runs that are still as they were and not protected now. Gives their ids.
    /// Everyone waits for it, so it is asked for a few runs at a time.
    fn apply(&self, planned: &[Entry], mode: Mode, cutoff: f64) -> Vec<String> {
        let mut state = self.ws.write();
        let still = protected_run_ids(&self.ws, &state, &*self.keeps).ids;
        let planned: HashMap<&str, &Entry> = planned.iter().map(|entry| (entry.id.as_str(), entry)).collect();
        let fits: HashSet<String> = state
            .runs()
            .iter()
            .filter(|run| {
                planned.get(run.id.as_str()).is_some_and(|entry| entry.print == Print::of(run)) && !still.contains(&run.id) && run_timestamp(run) < cutoff
            })
            .map(|run| run.id.clone())
            .collect();
        if fits.is_empty() {
            return Vec::new();
        }
        if mode == Mode::Delete {
            state.retain_runs(|run| !fits.contains(&run.id));
        } else {
            state.change_runs(
                |run| fits.contains(&run.id),
                |run| {
                    if let Some(replacement) = planned.get(run.id.as_str()).and_then(|entry| entry.replacement.as_ref()) {
                        *run = replacement.clone();
                    }
                },
            );
        }
        fits.into_iter().collect()
    }
}

fn plan_empty(outcome: &Outcome, writing: bool) -> bool {
    !writing && outcome.entries.is_empty()
}

fn count(outcome: &Outcome, which: Mode, mode: Mode) -> usize {
    if which == mode { outcome.entries.len() } else { 0 }
}

async fn tracked_flush(store: &Arc<Store>) -> Result<()> {
    let _done = track("prune.save");
    store.flush().await
}

/// The answer of a prune.
fn summary(options: &Options, before: i64, after: i64, trimmed: usize, deleted: usize, archive: Option<&Path>, vacuum: Option<Value>) -> Value {
    let mut out = json!({
        "mode": options.mode.name(),
        "keepDays": options.keep_days,
        "keepRuns": options.keep_runs,
        "dryRun": options.dry_run,
        "beforeBytes": before,
        "afterBytes": after,
        "savedBytes": (before - after).max(0),
        "trimmedCount": trimmed,
        "deletedCount": deleted,
        "affectedCount": trimmed + deleted,
        "archivePath": archive.map(|path| path.to_string_lossy().into_owned()),
    });
    if let Some(vacuum) = vacuum {
        out.put("vacuum", vacuum);
    }
    out
}

/// Works out what each planned run comes to and, unless it is a dry run, writes the archive.
/// Returns the outcome and where the archive is.
fn scan(state: &State, plan: &HashSet<String>, mode: Mode, archive: Option<(PathBuf, String, String)>) -> Result<(Outcome, Option<PathBuf>)> {
    let mut outcome = Outcome::default();
    let mut writer = None;
    let mut path = None;
    if let Some((dir, stamp, header)) = &archive {
        files::private_dir(dir)?;
        let target = free_archive_path(dir, stamp);
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let file = options.open(&target)?;
        let mut gzip = GzEncoder::new(file, Compression::default());
        gzip.write_all(header.trim_end_matches('}').as_bytes())?;
        gzip.write_all(b",\"runs\":[")?;
        writer = Some(gzip);
        path = Some(target);
    }
    let made = (|| -> Result<()> {
        // A copy of each, so that its steps are in memory no longer than it takes.
        for run in state.runs().iter().filter(|run| plan.contains(&run.id)).cloned() {
            let print = Print::of(&run);
            let full = whole_run(&run);
            let (value, whole, bytes, replacement) = match mode {
                Mode::Delete => {
                    let whole = json_bytes(&full);
                    (Some(full), whole, whole, None)
                }
                Mode::Trim => match trim_run(&full) {
                    Some((trimmed, removed)) => {
                        let whole = json_bytes(&full);
                        let bytes = (whole - json_bytes(&trimmed)).max(0);
                        (Some(removed), whole, bytes, Some(run_from_json(trimmed)))
                    }
                    None => (None, 0, 0, None),
                },
            };
            let Some(value) = value else { continue };
            if let Some(gzip) = writer.as_mut() {
                if outcome.archived > 0 {
                    gzip.write_all(b",")?;
                }
                gzip.write_all(js::stringify(&value).as_bytes())?;
            }
            outcome.archived += 1;
            outcome.removed_bytes += bytes;
            outcome.entries.push(Entry { id: run.id.clone(), print, whole, bytes, replacement });
        }
        if let Some(mut gzip) = writer.take() {
            gzip.write_all(format!("],\"count\":{}}}", outcome.archived).as_bytes())?;
            let file = gzip.finish()?;
            file.sync_all()?;
        }
        Ok(())
    })();
    if let Err(error) = made {
        if let Some(path) = &path {
            let _ = fs::remove_file(path);
        }
        return Err(error);
    }
    Ok((outcome, path))
}

fn blocked(error: tokio::task::JoinError) -> bk_base::Error {
    bk_base::Error::new(error.to_string())
}

/// Hands the space a prune freed back to the disk:
/// - with incremental auto-vacuum on, a few thousand pages at a time, yielding between slices
/// - otherwise a full VACUUM, only when a person asked and at least [`VACUUM_MIN_FREE_BYTES`] and
///   [`VACUUM_MIN_FREE_RATIO`] of the file is free; it also turns on incremental auto-vacuum, so
///   later prunes never need another
/// - the automatic prune never runs a full VACUUM: the freed pages are reused by new writes
///
/// `{ kind: "incremental" | "full" | "skipped", freedBytes }`.
pub async fn compact_store(store: &Arc<Store>, mode: Compact, ws: &Workspace) -> Option<Value> {
    let skipped = || Some(json!({"kind": "skipped", "freedBytes": 0}));
    let ask = |sql: &'static str| {
        let store = store.clone();
        async move {
            spawn_blocking(move || store.with_long(|connection| connection.query_row(sql, [], |row| row.get::<_, i64>(0))))
                .await
                .map_err(blocked)
                .and_then(|read| read)
        }
    };
    let (Ok(page), Ok(free), Ok(count), Ok(auto)) =
        (ask("PRAGMA page_size").await, ask("PRAGMA freelist_count").await, ask("PRAGMA page_count").await, ask("PRAGMA auto_vacuum").await)
    else {
        return skipped();
    };
    let page = if page == 0 { 4096 } else { page };
    let (free_bytes, total) = (free * page, count * page);
    if free == 0 {
        return skipped();
    }
    if auto == 2 {
        let mut left = free;
        while left > 0 && !ws.is_closing() {
            let sliced = {
                let store = store.clone();
                spawn_blocking(move || {
                    tracked("prune.incremental_vacuum", || {
                        store.with_long(|connection| connection.execute_batch(&format!("PRAGMA incremental_vacuum({INCREMENTAL_VACUUM_PAGES});")))
                    })
                })
                .await
            };
            if !matches!(sliced, Ok(Ok(()))) {
                return skipped();
            }
            let Ok(next) = ask("PRAGMA freelist_count").await else { return skipped() };
            if next >= left {
                break;
            }
            left = next;
            tokio::task::yield_now().await;
        }
        if !ws.is_closing() {
            let store = store.clone();
            let _ = spawn_blocking(move || {
                tracked("prune.checkpoint", || store.with_long(|connection| connection.execute_batch("PRAGMA wal_checkpoint(PASSIVE);")))
            })
            .await;
        }
        return Some(json!({"kind": "incremental", "freedBytes": (free - left) * page}));
    }
    let worth = free_bytes >= VACUUM_MIN_FREE_BYTES && total > 0 && free_bytes as f64 / total as f64 >= VACUUM_MIN_FREE_RATIO;
    if mode != Compact::Auto || !worth {
        return skipped();
    }
    let store = store.clone();
    let vacuumed = spawn_blocking(move || {
        tracked("prune.vacuum", || {
            store.with_long(|connection| {
                connection.execute_batch("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA auto_vacuum = INCREMENTAL; VACUUM; PRAGMA wal_checkpoint(TRUNCATE);")
            })
        })
    })
    .await;
    match vacuumed {
        Ok(Ok(())) => Some(json!({"kind": "full", "freedBytes": free_bytes})),
        _ => skipped(),
    }
}

/// The timers of the automatic prune: one task, only while `settings.workspacePrune.auto` is on.
pub struct AutoPrune {
    pruner: Arc<Pruner>,
    ws: Arc<Workspace>,
    task: Mutex<Option<JoinHandle<()>>>,
    delay: Duration,
    every: Duration,
    poll: Duration,
}

impl AutoPrune {
    pub fn new(ws: &Arc<Workspace>, pruner: &Arc<Pruner>) -> Arc<Self> {
        Self::timed(ws, pruner, AUTO_PRUNE_DELAY, AUTO_PRUNE_EVERY, AUTO_PRUNE_POLL)
    }

    /// The same with other waits (tests).
    pub fn timed(ws: &Arc<Workspace>, pruner: &Arc<Pruner>, delay: Duration, every: Duration, poll: Duration) -> Arc<Self> {
        Arc::new(Self { pruner: pruner.clone(), ws: ws.clone(), task: Mutex::new(None), delay, every, poll })
    }

    fn wanted(&self) -> bool {
        self.ws.read().settings().at("workspacePrune").at("auto").as_bool() == Some(true)
    }

    /// Starts the timer when the preference is on and stops it when it is off. Call it when the host
    /// is ready and whenever settings change.
    pub fn refresh(self: &Arc<Self>) {
        let mut task = self.task.lock();
        if self.wanted() {
            if task.as_ref().is_none_or(JoinHandle::is_finished) {
                let this = self.clone();
                *task = Some(tokio::spawn(async move { this.go().await }));
            }
        } else if let Some(running) = task.take() {
            running.abort();
        }
    }

    /// Whether a timer is running.
    pub fn has_timer(&self) -> bool {
        self.task.lock().as_ref().is_some_and(|task| !task.is_finished())
    }

    pub fn stop(&self) {
        if let Some(running) = self.task.lock().take() {
            running.abort();
        }
    }

    async fn go(self: Arc<Self>) {
        let mut wait = self.delay;
        loop {
            tokio::select! {
                () = tokio::time::sleep(wait) => {}
                () = self.ws.closing().cancelled() => return,
            }
            wait = self.every;
            if !self.wanted() {
                return;
            }
            // A long-running turn is not permission to start a competing archive.
            if when_idle(&self.ws, self.poll, None).await
                && self.wanted()
                && let Err(error) = self.pruner.auto().await
            {
                tracing::error!("Auto-prune workspace: {error}");
            }
        }
    }

    /// Looks again when a setting was changed.
    pub fn listen(self: &Arc<Self>) -> Listening {
        let this = self.clone();
        self.ws.events.on(move |_, event| {
            if let Event::Told { name: "settings", .. } = event {
                this.refresh();
            }
        })
    }
}
