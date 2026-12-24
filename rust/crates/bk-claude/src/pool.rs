//! Runs of Claude Code that were started ahead of time and wait for a request (`ClaudePool`, `handOver`
//! and `removeLogs` in harness/claude.mjs).
//!
//! Each run serves one request and is then ended; taking one starts another in its place.
//!
//! A waiting run costs nothing of the person's plan: it makes no model request until it is given one.
//! It does hold memory (about 165 MB each, measured), so there are at most `size` of them, and they
//! are ended when no Claude request has come for `idle`.
//!
//! One of them less than `size` may have been told a request ahead of time ([`tell_ahead`](Inner::tell_ahead)):
//! the request that follows the one being answered now, as far as it is known. Such a run is that
//! conversation's only: a request takes it when it is the same in everything and in every turn the run
//! was told ([`take_ready`](Inner::take_ready)), and no other request is ever handed to it.
//!
//! Timers are tasks of the runtime the pool is used in. The system isn't asked to say when a run's log
//! changes (the JavaScript also does, with a clock behind it): the logs of runs that are still starting
//! are read ten times a second until every run has started, and a request that waits for one reads
//! them every 25 ms.

use std::{
    collections::VecDeque,
    io,
    ops::Deref,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use bk_base::{
    Value, json,
    json::{Json, truthy},
};
use tokio::{sync::watch, task::AbortHandle, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    Log,
    bridge::{Endpoint, ToolBridge},
    command::{Env, RunFiles, cli_args, run_environment, started_up, thinking_level},
    disk::{self, DiskReport},
    error::PlanError,
    launch::{WINDOWS, cli_launch},
    outline::Outline,
    proc::{Launch, Launcher, Proc, QUEUE_BYTES},
    relay::ClaudeRelay,
    scratch,
    tools::{ListedTool, TOOL_SERVER},
    wire::{sha256_hex, stringify},
};

/// How long a waiting run may take to accept a request. One that is still starting answers when its
/// startup lets it, which is the same wait a new run would have in the middle of its reply.
pub const HANDOVER: Duration = Duration::from_secs(15);
/// How long no run is told ahead after one couldn't be. Requests are handed over as they come meanwhile.
const REST: Duration = Duration::from_secs(60);
/// The most last marks that are remembered (`follows`).
const SEEN: usize = 64;
/// How often a request that waits for a run still starting looks at the runs' logs.
const LOOK: Duration = Duration::from_millis(25);

/// What a look for a run found.
enum Claim {
    /// This run is the request's now.
    Taken(Arc<Run>),
    /// The runs that wait are for another program or sign-in.
    Elsewhere,
    /// None is ready; `starting` says whether one is nearly there.
    Wait { starting: bool },
}

/// How the pool is run.
#[derive(Clone)]
pub struct PoolOptions {
    /// How many runs wait. Two: after one is taken for a request, the other has still finished starting
    /// when the next request follows at once (the runtime's request after a tool call).
    pub size: usize,
    /// How long without a Claude request before the waiting runs are ended.
    pub idle: Duration,
    /// How long after its start a run is taken to have finished starting whatever its log says
    /// ([`started_up`] reads it from the log; a version of Claude Code that words its log differently says
    /// nothing readable). A request handed to a run that is still starting would have its reply stopped in
    /// the middle, which is the fault the waiting is for. Zero takes every run as started.
    pub settle: Duration,
    /// How long a request waits for a run that has nearly finished starting before it is given a run of its own.
    pub grace: Duration,
    /// How long a run told ahead for one conversation is left alone when another conversation wants one told ahead.
    pub stale: Duration,
    /// Changes what is started (tests pass a stand-in program).
    pub launcher: Option<Launcher>,
    /// A started relay, so each waiting run points `ANTHROPIC_BASE_URL` at its own route.
    pub relay: Option<ClaudeRelay>,
    pub log: Log,
    /// Tells the host's record that a folder couldn't be written to.
    pub disk: Option<DiskReport>,
    /// How many bytes of what a waiting run says may wait to be taken.
    pub queue_bytes: usize,
}

impl PoolOptions {
    /// The defaults of the JavaScript, logging through `log`.
    pub fn new(log: Log) -> Self {
        Self {
            size: 2,
            idle: Duration::from_secs(10 * 60),
            settle: Duration::from_secs(20),
            grace: Duration::from_millis(1500),
            stale: Duration::from_secs(15),
            launcher: None,
            relay: None,
            log,
            disk: None,
            queue_bytes: QUEUE_BYTES,
        }
    }
}

/// What must be the same for a waiting run to serve a request: the program, its folder and its environment.
#[derive(Clone, Debug)]
pub struct Where {
    pub file: String,
    pub env: Env,
    pub cwd: PathBuf,
    /// Where a run's own files go.
    pub tmp: PathBuf,
}

/// Where a run's own files (prompt, tool list, settings, startup log) go when the caller names no
/// folder: beside the run's working folder, on the data folder's disk. Never the system's temporary folder.
pub fn run_files(cwd: &Path) -> Option<PathBuf> {
    if cwd.as_os_str().is_empty() {
        return None;
    }
    Some(cwd.parent().map_or_else(PathBuf::new, Path::to_path_buf).join("claude-tmp"))
}

/// How many requests were answered by a run told ahead, by a run handed the request as it came, and by a run of their own.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Counts {
    pub ahead: u64,
    pub handed: u64,
    pub own: u64,
}

/// What a run was told of a request before it came.
struct Ahead {
    count: usize,
    mark: String,
    at: Instant,
    endpoint: Option<Arc<dyn Endpoint>>,
    taken: bool,
    /// Whether the run took it all in: none until it is known.
    done: watch::Receiver<Option<bool>>,
}

/// A waiting run.
pub struct Run {
    proc: Proc,
    model: String,
    born: Instant,
    log_file: PathBuf,
    run_id: Option<String>,
    settled: AtomicBool,
    gone: AtomicBool,
    ahead: Mutex<Option<Ahead>>,
    due: Mutex<Option<AbortHandle>>,
}

fn locked<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl Run {
    /// The process.
    pub fn proc(&self) -> &Proc {
        &self.proc
    }

    /// The route this run's requests take through the relay.
    pub fn run_id(&self) -> Option<&str> {
        self.run_id.as_deref()
    }

    /// The model the run was started for.
    pub fn model(&self) -> &str {
        &self.model
    }

    /// What this run was told ahead of time, if it was: whether it took it in (waited for, at most `within`), the tool server's
    /// address it was given and how many turns it has.
    pub async fn told(&self, within: Duration) -> Option<Told> {
        let mut done = locked(&self.ahead).as_ref()?.done.clone();
        let outcome = tokio::time::timeout(within, done.wait_for(|told| told.is_some())).await;
        let taken_in = matches!(outcome, Ok(Ok(ref told)) if **told == Some(true));
        let ahead = locked(&self.ahead);
        let ahead = ahead.as_ref()?;
        Some(Told { taken_in, endpoint: ahead.endpoint.clone(), count: ahead.count })
    }

    /// Whether the run was told a request ahead.
    pub fn was_told(&self) -> bool {
        locked(&self.ahead).is_some()
    }

    fn alive(&self) -> bool {
        !self.gone.load(Ordering::SeqCst) && !self.proc.exited()
    }

    /// How many turns the run was told ahead of time, if it was.
    pub fn told_count(&self) -> Option<usize> {
        locked(&self.ahead).as_ref().map(|ahead| ahead.count)
    }

    /// When the run was started.
    pub fn born(&self) -> Instant {
        self.born
    }

    /// Whether the run's own account of its startup says it is over.
    pub fn is_settled(&self) -> bool {
        self.settled.load(Ordering::SeqCst)
    }
}

/// What a run took in ahead of time.
pub struct Told {
    pub taken_in: bool,
    pub endpoint: Option<Arc<dyn Endpoint>>,
    pub count: usize,
}

/// The request that is to follow the one being answered, as far as it is known.
pub struct TellRequest {
    pub system: String,
    pub tools: Vec<ListedTool>,
    pub extra: Value,
    pub effort: Option<String>,
    pub max_tokens: i64,
    pub model: String,
    pub fast_mode: bool,
    pub bridge: Arc<dyn ToolBridge>,
    pub shape: Outline,
}

#[derive(Clone)]
struct Last {
    wh: Where,
    model: String,
}

#[derive(Default)]
struct State {
    waiting: Vec<Arc<Run>>,
    key: String,
    timer: Option<AbortHandle>,
    /// Where the waiting runs keep their logs: a folder only this person can read, emptied as runs end.
    logs: Option<PathBuf>,
    started: u64,
    /// What the runs that wait were last started for, so one that is ended can be replaced at once.
    last: Option<Last>,
    /// The last mark of each request answered lately.
    seen: VecDeque<String>,
    /// No run is told ahead before this time: one couldn't be, a moment ago.
    rest: Option<Instant>,
    counts: Counts,
    ticker: Option<AbortHandle>,
    /// The pool was closed: nothing is started again.
    closed: bool,
    /// Places taken by runs that are being started: a run counts toward `size` from before it is spawned, so runs started at the
    /// same time on different threads never fill more places than there are.
    starting: usize,
    /// Counts the times the pool was stopped; a run started before a stop and ready after it is ended instead of kept.
    generation: u64,
}

/// Why a run could not be started.
struct NotStarted {
    message: String,
    cause: Option<io::Error>,
}

impl From<io::Error> for NotStarted {
    fn from(error: io::Error) -> Self {
        Self { message: error.to_string(), cause: Some(error) }
    }
}

impl From<String> for NotStarted {
    fn from(message: String) -> Self {
        Self { message, cause: None }
    }
}

/// The pool's state and the work on it.
pub struct Inner {
    me: Weak<Inner>,
    opts: PoolOptions,
    state: Mutex<State>,
}

/// Ends the pool's runs when the last handle goes.
struct Guard(Arc<Inner>);

impl Drop for Guard {
    fn drop(&mut self) {
        self.0.stop();
    }
}

/// A pool of waiting runs. Cloning gives another handle to the same pool; the runs end with the last one.
#[derive(Clone)]
pub struct ClaudePool {
    guard: Arc<Guard>,
}

impl Deref for ClaudePool {
    type Target = Inner;
    fn deref(&self) -> &Inner {
        &self.guard.0
    }
}

impl ClaudePool {
    pub fn new(opts: PoolOptions) -> Self {
        let inner = Arc::new_cyclic(|me| Inner { me: me.clone(), opts, state: Mutex::new(State::default()) });
        Self { guard: Arc::new(Guard(inner)) }
    }
}

/// What a run is told when it is handed a request.
pub struct HandOver<'a> {
    pub system: &'a str,
    pub endpoint: Option<&'a Arc<dyn Endpoint>>,
    pub extra: &'a Value,
    pub effort: Option<&'a str>,
    pub max_tokens: i64,
    pub model: &'a str,
    pub fast_mode: bool,
    pub within: Duration,
}

/// Tells a waiting run its request, with Claude Code's own control messages (the ones its SDK sends):
/// the system prompt, the tool server, the extra request fields and the model. Fails when the run
/// refuses one or doesn't answer in time.
pub async fn hand_over(proc: &Proc, run_model: &str, request: &HandOver<'_>) -> Result<(), PlanError> {
    let until = Instant::now() + request.within;
    let mut sent = 0;
    let mut control = async |body: Value| -> Result<(), PlanError> {
        sent += 1;
        let id = format!("botkins_{sent}");
        proc.write_line(&stringify(&json!({ "type": "control_request", "request_id": id, "request": body }))).await;
        loop {
            let left = until.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
            let Some(event) = proc.next(Some(left)).await? else { return Err(PlanError::api("Claude Code stopped before it took the request.")) };
            if event.text("type") != Some("control_response") || event.at("response").text("request_id") != Some(id.as_str()) {
                continue;
            }
            if event.at("response").text("subtype") != Some("success") {
                return Err(PlanError::api(format!("Claude Code refused a part of the request ({}).", body.text("subtype").unwrap_or("undefined"))));
            }
            return Ok(());
        }
    };
    control(json!({ "subtype": "initialize", "systemPrompt": [request.system] })).await?;
    if let Some(endpoint) = request.endpoint {
        control(json!({ "subtype": "mcp_set_servers", "servers": { TOOL_SERVER: { "type": "http", "url": endpoint.url(), "headers": endpoint.headers() } } }))
            .await?;
    }
    let mut env = bk_base::Map::new();
    env.insert("CLAUDE_CODE_EXTRA_BODY".to_owned(), json!(stringify(request.extra)));
    if let Some((name, value)) = thinking_level(request.effort) {
        env.insert(name.to_owned(), json!(value));
    }
    if request.max_tokens != 0 {
        env.insert("CLAUDE_CODE_MAX_OUTPUT_TOKENS".to_owned(), json!(request.max_tokens.to_string()));
    }
    let mut settings = bk_base::Map::new();
    if request.fast_mode {
        settings.insert("fastMode".to_owned(), json!(true));
    }
    settings.insert("env".to_owned(), Value::Object(env));
    control(json!({ "subtype": "apply_flag_settings", "settings": settings })).await?;
    if run_model != request.model {
        control(json!({ "subtype": "set_model", "model": request.model })).await?;
    }
    Ok(())
}

impl Inner {
    fn st(&self) -> MutexGuard<'_, State> {
        locked(&self.state)
    }

    fn say(&self, line: &str) {
        (self.opts.log)(line);
    }

    /// The relay the runs point at, if there is one.
    pub fn relay(&self) -> Option<&ClaudeRelay> {
        self.opts.relay.as_ref()
    }

    /// The pool's log.
    pub fn log(&self, line: &str) {
        self.say(line);
    }

    /// How many requests each kind of run has answered.
    pub fn counts(&self) -> Counts {
        self.st().counts
    }

    /// Counts a request answered by a run of this kind.
    pub fn count(&self, kind: Served) {
        let mut state = self.st();
        match kind {
            Served::Ahead => state.counts.ahead += 1,
            Served::Handed => state.counts.handed += 1,
            Served::Own => state.counts.own += 1,
        }
    }

    /// Whether no run is told ahead now because one couldn't be, a moment ago.
    pub fn resting(&self) -> bool {
        self.st().rest.is_some_and(|rest| Instant::now() < rest)
    }

    /// The folder the waiting runs keep their logs in, while there is one.
    pub fn logs_dir(&self) -> Option<PathBuf> {
        self.st().logs.clone()
    }

    /// Whether the logs of runs that are still starting are being looked at.
    pub fn watching(&self) -> bool {
        self.st().ticker.is_some()
    }

    /// How many runs wait, whatever their state.
    pub fn waiting(&self) -> usize {
        self.st().waiting.len()
    }

    /// The waiting runs, for a test to look at.
    pub fn runs(&self) -> Vec<Arc<Run>> {
        self.st().waiting.clone()
    }

    fn spawn<F: Future<Output = ()> + Send + 'static>(&self, work: impl FnOnce(Arc<Inner>) -> F) -> Option<AbortHandle> {
        let me = self.me.upgrade()?;
        Some(tokio::spawn(work(me)).abort_handle())
    }

    /// True once a run has finished starting, as its own log says, or has had the longest time allowed for it.
    pub fn settled(&self, run: &Run) -> bool {
        if run.settled.load(Ordering::SeqCst) {
            return true;
        }
        let mut over = run.born.elapsed() >= self.opts.settle;
        if !over {
            // No log yet reads as not started.
            over = std::fs::read(&run.log_file).is_ok_and(|log| started_up(&String::from_utf8_lossy(&log)));
        }
        if !over {
            return false;
        }
        run.settled.store(true, Ordering::SeqCst);
        if let Some(due) = locked(&run.due).take() {
            due.abort();
        }
        true
    }

    /// Looks at the logs of the runs that are still starting, so that a request that comes later reads no log at all.
    fn watch(&self) {
        let mut state = self.st();
        if state.ticker.is_some() {
            return;
        }
        state.ticker = self.spawn(|me| async move {
            loop {
                tokio::time::sleep(Duration::from_millis(100)).await;
                let runs = me.st().waiting.clone();
                if !runs.iter().any(|run| !run.gone.load(Ordering::SeqCst) && !me.settled(run)) {
                    me.unwatch();
                    return;
                }
            }
        });
    }

    fn unwatch(&self) {
        if let Some(ticker) = self.st().ticker.take() {
            ticker.abort();
        }
    }

    /// The waiting runs that are still there to be taken.
    fn alive(&self) -> Vec<Arc<Run>> {
        self.st().waiting.iter().filter(|run| run.alive()).cloned().collect()
    }

    /// True when a run was told ahead exactly how this request begins, and the request goes on from there.
    fn told_for(run: &Run, shape: &Outline) -> bool {
        run.told_count().is_some_and(|count| {
            count < shape.marks.len() && count > 0 && locked(&run.ahead).as_ref().is_some_and(|ahead| shape.marks[count - 1] == ahead.mark)
        })
    }

    /// What must be the same for a waiting run to serve a request.
    pub fn key_of(wh: &Where) -> String {
        let env: Vec<Value> = wh.env.iter().map(|(name, value)| json!([name, value])).collect();
        sha256_hex(&[stringify(&json!([wh.file, wh.cwd.to_string_lossy(), env])).as_bytes()])
    }

    /// A run for a request with this program and environment, its startup over: the one that was told
    /// this request ahead of time when there is one (`shape`, the request as [`outline`](crate::outline::outline)
    /// gives it), else one that has been told nothing. When none has finished starting it waits a moment
    /// (`grace`) for one that is nearly there. Then it gives none: the request gets a run of its own, as it
    /// would without a pool. A request never waits out a whole startup, which on a busy computer takes
    /// longer than starting one for it does: a turn that calls many tools makes many requests in a row,
    /// and would wait that long for each. The person's Stop (`signal`) ends the wait with a 499.
    pub async fn take_ready(&self, wh: &Where, signal: &CancellationToken, shape: &Outline) -> Result<Option<Arc<Run>>, PlanError> {
        if Self::key_of(wh) != self.st().key {
            return Ok(None);
        }
        self.touch();
        let until = Instant::now() + self.opts.grace;
        let key = Self::key_of(wh);
        loop {
            if signal.is_cancelled() {
                return Err(PlanError::cancelled());
            }
            // Reading a log is not done under the lock: a run's startup only ever goes from not over to over.
            for each in self.alive() {
                self.settled(&each);
            }
            match self.claim_ready(&key, shape) {
                Claim::Taken(run) => return Ok(Some(run)),
                Claim::Elsewhere => return Ok(None),
                Claim::Wait { starting } => {
                    let left = until.saturating_duration_since(Instant::now());
                    if left.is_zero() || !starting {
                        return Ok(None);
                    }
                    tokio::select! {
                        () = tokio::time::sleep(left.min(LOOK)) => {}
                        () = signal.cancelled() => {}
                    }
                }
            }
        }
    }

    /// Looks for a run for a request and, in the same hold of the lock, takes it: only one of the requests that look at once gets a
    /// run, and a run that was taken is not there for the next to look at. The run that was told the most of this request, else
    /// one that was told nothing; and only one that has finished starting.
    fn claim_ready(&self, key: &str, shape: &Outline) -> Claim {
        let mut state = self.st();
        if state.key != key {
            return Claim::Elsewhere;
        }
        let alive: Vec<Arc<Run>> = state.waiting.iter().filter(|run| run.alive()).cloned().collect();
        // The run that was told the most of this request.
        let mut told: Option<&Arc<Run>> = None;
        for each in alive.iter().filter(|each| Self::told_for(each, shape)) {
            if told.is_none_or(|best| each.told_count() > best.told_count()) {
                told = Some(each);
            }
        }
        let run = told.filter(|told| told.is_settled()).or_else(|| alive.iter().find(|each| !each.was_told() && each.is_settled()));
        if let Some(run) = run {
            state.waiting.retain(|each| !Arc::ptr_eq(each, run));
            if let Some(ahead) = locked(&run.ahead).as_mut() {
                ahead.taken = true;
            }
            return Claim::Taken(run.clone());
        }
        // A run told ahead for another conversation is not this request's to wait for.
        let starting = alive.iter().any(|each| !each.was_told() || told.is_some_and(|told| Arc::ptr_eq(told, each)));
        Claim::Wait { starting }
    }

    /// Takes a run out of the waiting ones for good. True for the one caller that did: whoever gets true owns the run, and
    /// nobody else can take it, tell it a request or end it from here on.
    fn claim(&self, run: &Arc<Run>) -> bool {
        let mut state = self.st();
        let before = state.waiting.len();
        state.waiting.retain(|each| !Arc::ptr_eq(each, run));
        state.waiting.len() < before
    }

    /// Ends a run that waits, unless a request took it first.
    fn discard(&self, run: &Arc<Run>, failed: bool) {
        if self.claim(run) {
            self.end(run, failed);
        }
    }

    /// Starts runs until `size` wait, for `model` (the model the next request is most likely to name).
    pub fn ensure(&self, wh: &Where, model: &str) {
        if wh.file.is_empty() || model.is_empty() || self.opts.size < 1 {
            return;
        }
        let key = Self::key_of(wh);
        // A different program or sign-in environment: the runs that wait were started for another. The key is changed and those
        // runs are taken in one hold of the lock, so a request that is starting runs for the new key at the same moment never
        // has them ended by this one.
        let ended = {
            let mut state = self.st();
            let previous = std::mem::replace(&mut state.key, key.clone());
            let ended = (!previous.is_empty() && previous != key).then(|| Self::drain(&mut state));
            state.last = Some(Last { wh: wh.clone(), model: model.to_owned() });
            ended
        };
        if let Some((runs, logs)) = ended {
            self.finish_stop(runs, logs);
        }
        self.touch();
        while let Some(generation) = self.reserve(&key) {
            if !self.start_one(wh, model, &key, generation) {
                return;
            }
        }
        let starting = {
            let state = self.st();
            state.logs.is_some() && state.waiting.iter().any(|run| !run.settled.load(Ordering::SeqCst))
        };
        if starting {
            self.watch();
        }
    }

    /// Takes a place for a run that is about to be started, when there is one: fewer runs wait or are being started than `size`, the
    /// pool is open and still for `key`. The place counts from here until `start_one` has put its run in, so threads that look
    /// at the same time are given different places, never the same one. Gives the stop count to start the run under.
    fn reserve(&self, key: &str) -> Option<u64> {
        let mut state = self.st();
        if state.closed || state.key != key || state.waiting.len() + state.starting >= self.opts.size {
            return None;
        }
        state.starting += 1;
        Some(state.generation)
    }

    /// Gives a place back that `start_one` did not use.
    fn unreserve(&self) {
        let mut state = self.st();
        state.starting = state.starting.saturating_sub(1);
    }

    /// Starts one waiting run in a place taken with `reserve`. False when it couldn't be started, which is told in the log.
    fn start_one(&self, wh: &Where, model: &str, key: &str, generation: u64) -> bool {
        let mut run_id: Option<String> = None;
        let started = (|| -> Result<(Proc, PathBuf), NotStarted> {
            scratch::make_dir(&wh.cwd, false)?;
            scratch::make_dir(&wh.tmp, true)?;
            let existing = self.st().logs.clone();
            let logs = match existing {
                Some(logs) => logs,
                None => {
                    let made = scratch::make_temp_dir(&wh.tmp, "botkins-claude-logs-")?;
                    self.st().logs = Some(made.clone());
                    made
                }
            };
            let number = {
                let mut state = self.st();
                state.started += 1;
                state.started
            };
            let log_file = logs.join(format!("{number}.log"));
            let mut env = run_environment(&wh.env, Some(&wh.tmp.to_string_lossy()), WINDOWS);
            if let Some(relay) = self.opts.relay.as_ref().filter(|relay| relay.base_url().is_some()) {
                let opened = relay.open_run(wh.env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some(&wh.env))?;
                run_id = Some(opened.run_id);
                env.insert("ANTHROPIC_BASE_URL".to_owned(), opened.url);
            }
            let args = cli_args(model, &RunFiles::default(), Some(&log_file.to_string_lossy()));
            let command = cli_launch(&wh.file, &args, &env, WINDOWS, std::env::var("SystemRoot").ok().as_deref())?;
            let mut launch = Launch { command, cwd: wh.cwd.clone(), env };
            if let Some(launcher) = &self.opts.launcher {
                launch = launcher(launch);
            }
            Ok((Proc::spawn_bounded(&launch, self.opts.queue_bytes)?, log_file))
        })();
        let (proc, log_file) = match started {
            Ok(started) => started,
            Err(failure) => {
                if let (Some(id), Some(relay)) = (&run_id, &self.opts.relay) {
                    relay.release(id);
                }
                if let (Some(cause), Some(report)) = (&failure.cause, &self.opts.disk)
                    && disk::is_write_failure(cause)
                {
                    report(cause, &format!("{}/", wh.tmp.to_string_lossy()), "Claude Code runs");
                }
                self.say(&format!("harness: a waiting Claude Code run didn't start: {}", failure.message));
                self.unreserve();
                return false;
            }
        };
        let run = Arc::new(Run {
            proc,
            model: model.to_owned(),
            born: Instant::now(),
            log_file,
            run_id,
            settled: AtomicBool::new(false),
            gone: AtomicBool::new(false),
            ahead: Mutex::new(None),
            due: Mutex::new(None),
        });
        // The run takes its place only if the pool is as it was when the place was taken: not stopped, closed or started for
        // another program in the meantime. Otherwise it is ended, and nothing waits that a stop was to end.
        let kept = {
            let mut state = self.st();
            state.starting = state.starting.saturating_sub(1);
            let kept = !state.closed && state.key == key && state.generation == generation;
            if kept {
                state.waiting.push(run.clone());
            }
            kept
        };
        if !kept {
            self.end(&run, false);
            return false;
        }
        // When the process exits the run is gone.
        let watched = run.clone();
        self.spawn(|me| async move {
            watched.proc.wait_exit().await;
            me.dropped(&watched);
        });
        if !self.settled(&run) {
            // The longest a startup is given, to the moment.
            let settle = self.opts.settle + Duration::from_millis(5);
            let watched = run.clone();
            *locked(&run.due) = self.spawn(|me| async move {
                tokio::time::sleep(settle).await;
                me.settled(&watched);
            });
        }
        true
    }

    /// A run whose process has exited.
    fn dropped(&self, run: &Arc<Run>) {
        run.gone.store(true, Ordering::SeqCst);
        if let Some(due) = locked(&run.due).take() {
            due.abort();
        }
        self.st().waiting.retain(|each| !Arc::ptr_eq(each, run));
        // The tool server's address a run was told ahead is the run's own: it goes when the run does.
        if let Some(endpoint) = locked(&run.ahead).as_ref().and_then(|ahead| ahead.endpoint.clone()) {
            endpoint.close();
        }
        if let (Some(id), Some(relay)) = (&run.run_id, &self.opts.relay) {
            relay.release(id);
        }
        // Its log names the account and the folders it looked in: it goes when the run does.
        let _ = std::fs::remove_file(&run.log_file);
    }

    /// A run for a request with this program and environment that has been told nothing yet: one that
    /// has finished starting when there is one, else the one that has waited longest; none when none waits.
    pub fn take(&self, wh: &Where) -> Option<Arc<Run>> {
        let key = Self::key_of(wh);
        if key != self.st().key {
            return None;
        }
        self.touch();
        for each in self.alive() {
            self.settled(&each);
        }
        // Chosen and taken in one hold of the lock, so that two requests are never given the same run.
        let mut state = self.st();
        if state.key != key {
            return None;
        }
        let free: Vec<Arc<Run>> = state.waiting.iter().filter(|each| each.alive() && !each.was_told()).cloned().collect();
        let run = free.iter().find(|each| each.is_settled()).or_else(|| free.first()).cloned()?;
        state.waiting.retain(|each| !Arc::ptr_eq(each, &run));
        Some(run)
    }

    /// Whether a request goes on from one this pool was asked before: the same in everything, with turns
    /// added at its end, which is what a harness sends after a tool call. Only for such a request is a run
    /// told ahead ([`tell_ahead`](Self::tell_ahead)). A harness that rewrote its conversation from one request
    /// to the next would never find the run that was told, and every one would be a run started for nothing.
    pub fn follows(&self, shape: &Outline) -> bool {
        let mut state = self.st();
        let goes_on = shape.marks.iter().rev().skip(1).any(|mark| state.seen.contains(mark));
        if let Some(last) = shape.marks.last() {
            state.seen.retain(|seen| seen != last);
            state.seen.push_back(last.clone());
        }
        while state.seen.len() > SEEN {
            state.seen.pop_front();
        }
        goes_on
    }

    /// Tells a waiting run, ahead of time, the request that will follow the one `request.shape` outlines: all that
    /// this request says (the system prompt, the tool server, the extra fields, the model) and every one
    /// of its turns, replayed. What follows is this request with the reply and the tools' results added,
    /// so when it comes there are only those to send ([`take_ready`](Self::take_ready) finds the run).
    ///
    /// A run that was told an earlier state of this conversation and not taken (its startup wasn't over
    /// when the request came) is told the turns since, and waits on. At most one run less than `size` is
    /// told ahead, so a request of any other conversation still finds a run that was told nothing. A run
    /// told for another conversation is left alone until nothing has taken it for `stale`; until then this
    /// conversation's requests are handed over as they come.
    pub fn tell_ahead(&self, wh: &Where, request: Arc<TellRequest>) {
        let resting = self.st().rest.is_some_and(|rest| Instant::now() < rest);
        if self.opts.size < 2 || Self::key_of(wh) != self.st().key || resting {
            return;
        }
        let shape = &request.shape;
        let count = shape.lines.len();
        let Some(mark) = shape.marks.last().cloned() else { return };
        // Runs that were told how this conversation began, the one that was told the most first.
        let mut known: Vec<Arc<Run>> = self
            .alive()
            .into_iter()
            .filter(|each| {
                locked(&each.ahead).as_ref().is_some_and(|ahead| ahead.count <= count && ahead.count > 0 && shape.marks[ahead.count - 1] == ahead.mark)
            })
            .collect();
        known.sort_by_key(|each| std::cmp::Reverse(each.told_count()));
        let mut known = known.into_iter();
        let most = known.next();
        // One was told exactly this already (the request was sent again).
        if most.as_ref().is_some_and(|most| most.told_count() == Some(count)) {
            return;
        }
        for each in known {
            self.discard(&each, false);
        }
        if let Some(most) = most {
            // Only a run that still waits is told more. One that a request took since was looked at is that request's, and is
            // not told anything from here: the check and the change are made in one hold of the pool's lock.
            let updated = {
                let state = self.st();
                let waiting = state.waiting.iter().any(|each| Arc::ptr_eq(each, &most)) && most.alive();
                let mut guard = locked(&most.ahead);
                match guard.as_mut().filter(|ahead| waiting && !ahead.taken) {
                    Some(ahead) => {
                        let from = ahead.count;
                        let previous = ahead.done.clone();
                        let (sender, receiver) = watch::channel(None);
                        ahead.count = count;
                        ahead.mark = mark;
                        ahead.at = Instant::now();
                        ahead.done = receiver;
                        Some((from, previous, sender))
                    }
                    None => None,
                }
            };
            let Some((from, previous, sender)) = updated else { return };
            let run = most.clone();
            self.spawn(|me| async move {
                let told = wait_told(previous).await;
                let outcome = if told { me.telling(&run, me.tell(&run, &request, from)).await } else { false };
                let _ = sender.send(Some(outcome));
            });
            return self.top_up();
        }
        let told: Vec<Arc<Run>> = self.alive().into_iter().filter(|each| each.was_told()).collect();
        if told.len() >= self.opts.size - 1 {
            let stale = told.iter().find(|each| locked(&each.ahead).as_ref().is_some_and(|ahead| ahead.at.elapsed() >= self.opts.stale)).cloned();
            let Some(stale) = stale else { return self.top_up() };
            self.discard(&stale, false);
        }
        let free: Vec<Arc<Run>> = self.alive().into_iter().filter(|each| !each.was_told()).collect();
        // One that is still starting takes it in as its startup lets it, which is no later than it could be taken at all.
        let run = free.iter().find(|each| self.settled(each)).or_else(|| free.first()).cloned();
        if let Some(run) = run {
            let (sender, receiver) = watch::channel(None);
            // The run is told only if it still waits and has been told nothing, which is looked at where it is marked as told.
            let marked = {
                let state = self.st();
                let mut guard = locked(&run.ahead);
                let free = state.waiting.iter().any(|each| Arc::ptr_eq(each, &run)) && run.alive() && guard.is_none();
                if free {
                    *guard = Some(Ahead { count, mark, at: Instant::now(), endpoint: None, taken: false, done: receiver });
                }
                free
            };
            if !marked {
                return self.top_up();
            }
            let told = run.clone();
            self.spawn(|me| async move {
                let outcome = me.telling(&told, me.tell(&told, &request, 0)).await;
                let _ = sender.send(Some(outcome));
            });
        }
        self.top_up();
    }

    /// Whether a run took in what it was being told. One that didn't is ended, and none is told for a while.
    async fn telling(&self, run: &Arc<Run>, work: impl Future<Output = Result<(), PlanError>>) -> bool {
        match work.await {
            Ok(()) => true,
            Err(error) => {
                // A run that was ended while it was told (the pool stopped, another conversation's turn
                // came), or taken for a request since, is its ender's or that request's to deal with.
                if run.gone.load(Ordering::SeqCst) || locked(&run.ahead).as_ref().is_none_or(|ahead| ahead.taken) {
                    return false;
                }
                // It refused or didn't answer: it is ended and another is started in its place. A request that took the run in
                // the meantime has it, and it is not ended from here.
                self.say(&format!("harness: a waiting Claude Code run couldn't be told a request ahead: {}", error.message));
                self.discard(run, true);
                self.top_up();
                false
            }
        }
    }

    /// Tells a run a request's beginning: the control messages a hand-over sends, then each turn,
    /// replayed and acknowledged. With `from`, the run has all of that up to that turn already.
    async fn tell(&self, run: &Arc<Run>, request: &TellRequest, from: usize) -> Result<(), PlanError> {
        // A run that is still starting answers when its startup lets it.
        let within = self.opts.settle + HANDOVER;
        if from == 0 {
            let endpoint = if request.tools.is_empty() { None } else { Some(request.bridge.open(&request.tools).await?) };
            if let Some(ahead) = locked(&run.ahead).as_mut() {
                ahead.endpoint = endpoint.clone();
            }
            if run.gone.load(Ordering::SeqCst) {
                if let Some(endpoint) = endpoint {
                    endpoint.close();
                }
                return Err(PlanError::api("The run ended."));
            }
            let handing = HandOver {
                system: &request.system,
                endpoint: endpoint.as_ref(),
                extra: &request.extra,
                effort: request.effort.as_deref(),
                max_tokens: request.max_tokens,
                model: &request.model,
                fast_mode: request.fast_mode,
                within,
            };
            hand_over(&run.proc, &run.model, &handing).await?;
        }
        for (index, line) in request.shape.lines.iter().enumerate() {
            if index < from {
                continue;
            }
            if run.gone.load(Ordering::SeqCst) {
                return Err(PlanError::api("The run ended."));
            }
            run.proc.write_line(line).await;
            if request.shape.kinds[index] != "user" {
                continue;
            }
            loop {
                let Some(ack) = run.proc.next(Some(within)).await? else { return Err(PlanError::api("The run ended.")) };
                if ack.text("type") != Some("result") {
                    continue;
                }
                if ack.number("num_turns") != Some(0.0) || truthy(ack.at("is_error")) {
                    return Err(PlanError::api("It can't be given a conversation to continue."));
                }
                break;
            }
        }
        Ok(())
    }

    /// The reply to the request `shape` outlines called no tool, so no request follows it at once. The run
    /// that was told ahead for it is ended, and one that any request can take is started in its place while
    /// there is time for it to finish starting.
    pub fn release(&self, shape: &Outline) {
        let count = shape.lines.len();
        for each in self.alive() {
            let told = locked(&each.ahead).as_ref().is_some_and(|ahead| ahead.count == count && shape.marks.get(count.wrapping_sub(1)) == Some(&ahead.mark));
            if told {
                self.discard(&each, false);
            }
        }
        self.top_up();
    }

    /// Ends one run, with the tool server's address it was told ahead. `failed`: it couldn't be told, so none is for a while.
    pub fn end(&self, run: &Arc<Run>, failed: bool) {
        {
            let mut state = self.st();
            if failed {
                state.rest = Some(Instant::now() + REST);
            }
            state.waiting.retain(|each| !Arc::ptr_eq(each, run));
        }
        run.gone.store(true, Ordering::SeqCst);
        if let Some(due) = locked(&run.due).take() {
            due.abort();
        }
        run.proc.stop_reading();
        if let Some(endpoint) = locked(&run.ahead).as_ref().and_then(|ahead| ahead.endpoint.clone()) {
            endpoint.close();
        }
        if let (Some(id), Some(relay)) = (&run.run_id, &self.opts.relay) {
            relay.release(id);
        }
        run.proc.kill();
    }

    /// Starts runs in place of ones that were ended, for what the last request asked.
    pub fn top_up(&self) {
        let last = {
            let state = self.st();
            if state.key.is_empty() { None } else { state.last.clone() }
        };
        if let Some(last) = last {
            self.ensure(&last.wh, &last.model);
        }
    }

    fn touch(&self) {
        let idle = self.opts.idle;
        let timer = self.spawn(|me| async move {
            tokio::time::sleep(idle).await;
            me.stop();
        });
        let mut state = self.st();
        if let Some(previous) = std::mem::replace(&mut state.timer, timer) {
            previous.abort();
        }
    }

    /// Ends every run that waits, for good: a turn that ends later starts none in their place. The host calls this when it stops,
    /// so that nothing of the pool outlives it.
    pub fn close(&self) {
        self.st().closed = true;
        self.stop();
    }

    /// Ends every run that waits.
    pub fn stop(&self) {
        let (runs, logs) = Self::drain(&mut self.st());
        self.finish_stop(runs, logs);
    }

    /// What stopping does to the pool's own state: the runs that wait and their logs' folder are handed over to be ended.
    fn drain(state: &mut State) -> (Vec<Arc<Run>>, Option<PathBuf>) {
        if let Some(timer) = state.timer.take() {
            timer.abort();
        }
        // Nothing is started in place of a run that is ended from here on, and a run that is being started is not kept.
        state.last = None;
        state.generation += 1;
        (std::mem::take(&mut state.waiting), state.logs.take())
    }

    /// Ends the runs `drain` took, and removes their logs.
    fn finish_stop(&self, runs: Vec<Arc<Run>>, logs: Option<PathBuf>) {
        self.unwatch();
        for run in &runs {
            self.end(run, false);
        }
        if let Some(logs) = logs {
            scratch::remove_logs(logs);
        }
    }
}

/// Whether the earlier telling of a run went well.
async fn wait_told(mut done: watch::Receiver<Option<bool>>) -> bool {
    done.wait_for(|told| told.is_some()).await.is_ok_and(|told| *told == Some(true))
}

/// Which kind of run answered a request.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Served {
    /// A run that was told the request ahead of time.
    Ahead,
    /// A waiting run that was handed the request as it came.
    Handed,
    /// A run started for the request.
    Own,
}
