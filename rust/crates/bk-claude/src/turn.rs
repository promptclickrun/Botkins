//! One Messages request answered with one run of Claude Code (`claudeTurn` in harness/claude.mjs).
//!
//! The request goes to a run that waits (see [`pool`](crate::pool)), or to a run started for it. The
//! conversation is replayed to the run turn by turn, the last turn is the question, and the first
//! model turn of the reply is passed on as the stream events Claude Code wrote it with.
//!
//! A run has no silence limit: Claude Code may think or run a tool for as long as it takes, and the
//! person's Stop (the cancellation token) or the run's exit ends it. Everything the turn made (files,
//! the process, the tool server's address, the relay's route) goes when the turn does, however it ends,
//! also when the caller drops it halfway.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use bk_base::{
    Map, Value, js, json,
    json::{Json, JsonMut, truthy},
};
use futures_util::future::BoxFuture;
use tokio::{task::AbortHandle, time::Instant};
use tokio_util::sync::CancellationToken;

use crate::{
    Log,
    bridge::{Endpoint, ToolBridge},
    command::{Env, RunFiles, cli_args, failure, last_said, run_environment, thinking_level},
    disk::{self, DiskReport},
    error::PlanError,
    frames::{collect_tool_reference_results, frames},
    launch::{WINDOWS, cli_launch},
    outline::{Basis, Outline, ThinkingModels, ThinkingTracker, outline, session_id_for},
    pool::{ClaudePool, HANDOVER, HandOver, Run, Served, TellRequest, Where, hand_over, run_files},
    proc::{Launch, Launcher, Proc, QUEUE_BYTES},
    references::is_anthropic_tool_search,
    relay::{ClaudeRelay, Dispatch, Queried},
    scratch,
    tools::{ListedTool, PREFIX, TOOL_SERVER, ToolNames, extra_body, listed_tools, server_tools_of},
    wire::{Names, stringify},
};

/// Which relay a turn's runs talk through.
#[derive(Clone, Default)]
pub enum RelayChoice {
    /// The pool's relay; when there is none, a relay of the turn's own for as long as it lasts.
    #[default]
    Default,
    /// None: the run reaches Anthropic itself.
    Off,
    /// This one (started by the turn if it isn't).
    Use(ClaudeRelay),
}

/// Where a reply goes.
pub trait TurnSink: Send {
    /// Each stream event of the reply, tool names as the runtime knows them.
    fn emit(&mut self, event: Value);
    /// Resolves when the reader of the reply has room for more. The turn reads nothing more from Claude Code until then, so a
    /// slow reader slows Claude Code down and nothing piles up. The person's Stop ends the wait. Without a limit it is at once.
    fn room(&mut self) -> BoxFuture<'static, ()> {
        Box::pin(async {})
    }
    /// The reply is whole, so the caller can finish its answer. What follows never holds the answer back.
    fn ended(&mut self) {}
    /// Whether to listen after the reply for what Claude Code says about the models it used (see [`report`](Self::report)).
    fn wants_report(&self) -> bool {
        false
    }
    /// What Claude Code said about the models it used, at the end of its run: each one's context window and the most it may
    /// write on this plan. It is waited for a few seconds after the reply.
    fn report(&mut self, _model_usage: Value) {}
}

/// How a turn is run.
#[derive(Clone)]
pub struct TurnOptions {
    /// The Claude Code program.
    pub file: String,
    pub fast_mode: bool,
    /// Its environment (the person's own, as the Claude provider prepares it).
    pub env: Env,
    /// A folder of Botkins' own for it to run in, the same every time.
    pub cwd: PathBuf,
    /// Where its own files go; beside `cwd` when none is named.
    pub tmp: Option<PathBuf>,
    /// The local tool server, to list the tools.
    pub bridge: Arc<dyn ToolBridge>,
    /// Aborts the run (the runtime hung up).
    pub signal: CancellationToken,
    /// How long after the reply Claude Code is listened to for its report.
    pub report_for: Duration,
    /// Runs that wait: the request goes to one, and another is started in its place.
    pub pool: Option<ClaudePool>,
    pub relay: RelayChoice,
    /// A session's map from signed reply and request digests to served model ids.
    pub thinking_models: Option<Arc<ThinkingModels>>,
    /// Told the tool-schema size of the request Claude Code sends.
    pub on_dispatch: Option<Dispatch>,
    /// The time to live ("1h") the relay gives each cache mark of the request Claude Code sends: a Botkins session's longer
    /// cache. None keeps Claude Code's own.
    pub cache_ttl: Option<String>,
    /// How long a waiting run may take to accept the request.
    pub handover: Duration,
    /// Changes what is started (tests pass a stand-in program).
    pub launcher: Option<Launcher>,
    pub disk: Option<DiskReport>,
    /// How many bytes of what Claude Code says may wait to be taken by the turn (a run of the turn's own; a waiting run has the
    /// pool's). Beyond that the process is not read from and waits on its pipe.
    pub queue_bytes: usize,
    pub log: Log,
}

impl TurnOptions {
    /// Options with the defaults of the JavaScript.
    pub fn new(file: impl Into<String>, env: Env, cwd: impl Into<PathBuf>, bridge: Arc<dyn ToolBridge>, log: Log) -> Self {
        Self {
            file: file.into(),
            fast_mode: false,
            env,
            cwd: cwd.into(),
            tmp: None,
            bridge,
            signal: CancellationToken::new(),
            report_for: Duration::from_millis(4000),
            pool: None,
            relay: RelayChoice::Default,
            thinking_models: None,
            on_dispatch: None,
            cache_ttl: None,
            handover: HANDOVER,
            launcher: None,
            disk: None,
            queue_bytes: QUEUE_BYTES,
            log,
        }
    }
}

/// The process a turn reads from.
enum Handle {
    Waiting(Arc<Run>),
    Own(Proc),
}

impl Handle {
    fn proc(&self) -> &Proc {
        match self {
            Self::Waiting(run) => run.proc(),
            Self::Own(proc) => proc,
        }
    }
}

/// Everything a turn made, taken away when it ends.
#[derive(Default)]
struct Made {
    dir: Option<PathBuf>,
    handle: Option<Arc<Handle>>,
    stop_on: Option<AbortHandle>,
    endpoint: Option<Arc<dyn Endpoint>>,
    relay: Option<ClaudeRelay>,
    run_id: Option<String>,
    own_relay: Option<ClaudeRelay>,
    pool: Option<(ClaudePool, Where, String)>,
}

impl Drop for Made {
    fn drop(&mut self) {
        // The run's files go first, whatever else fails below: they hold its prompt and its tool server's secret.
        if let Some(dir) = self.dir.take() {
            let _ = std::fs::remove_dir_all(dir);
        }
        if let Some(handle) = self.handle.take() {
            handle.proc().stop_reading();
            if let Some(stop) = self.stop_on.take() {
                stop.abort();
            }
            handle.proc().kill();
        }
        if let Some(endpoint) = self.endpoint.take() {
            endpoint.close();
        }
        if let (Some(id), Some(relay)) = (self.run_id.take(), &self.relay) {
            relay.release(&id);
        }
        self.own_relay.take();
        // However the request was answered, the runs that wait are topped up for the next one.
        if let Some((pool, wh, model)) = self.pool.take()
            && tokio::runtime::Handle::try_current().is_ok()
        {
            pool.ensure(&wh, &model);
        }
    }
}

fn not_installed(short: bool) -> PlanError {
    let how = "Install it from https://code.claude.com/docs/en/setup";
    PlanError::new(
        503,
        "api_error",
        if short {
            format!("Claude Code isn't installed. {how}.")
        } else {
            format!("Claude Code isn't installed. {how}, then sign in under Settings › Model providers.")
        },
    )
}

/// The error the way Node words a failed start: `spawn <file> <CODE>`.
fn start_failure(file: &str, error: &std::io::Error) -> PlanError {
    let code = match error.kind() {
        std::io::ErrorKind::NotFound => return not_installed(true),
        std::io::ErrorKind::PermissionDenied => "EACCES",
        _ => "",
    };
    let words = if code.is_empty() { error.to_string() } else { format!("spawn {file} {code}") };
    PlanError::new(503, "api_error", format!("Claude Code didn't start: {words}"))
}

/// A field's text the way a JavaScript join gives it: nothing for what isn't there.
fn joined_text(value: Option<&Value>) -> Option<String> {
    value.filter(|value| truthy(value)).map(js::string)
}

/// The system prompt of a request: the texts of its blocks, joined by a blank line.
pub(crate) fn system_text(system: &Value) -> String {
    let pieces: Vec<String> = match system {
        Value::Array(blocks) => blocks.iter().filter_map(|block| joined_text(block.get("text"))).collect(),
        Value::String(text) => vec![text.clone()].into_iter().filter(|text| !text.is_empty()).collect(),
        _ => Vec::new(),
    };
    pieces.join("\n\n")
}

/// Answers one Messages request with one run of Claude Code.
///
/// `body` is the request as the runtime wrote it: `{ model, system, messages, tools, output_config }`. A failure after the reply began
/// is returned too; the caller decides how to tell the runtime. A cancelled request is a 499.
pub async fn claude_turn(body: &Value, opts: &TurnOptions, sink: &mut dyn TurnSink) -> Result<(), PlanError> {
    if opts.file.is_empty() {
        return Err(not_installed(false));
    }
    let Some(model) = body.filled("model") else { return Err(PlanError::new(400, "invalid_request_error", "No model was named.")) };
    let names = ToolNames::new(body.at("tools"))?;
    let tools = listed_tools(body.at("tools"), &names);
    let server_tools = server_tools_of(body.at("tools"));
    let available: Names = tools.iter().map(|tool| names.original(&format!("{PREFIX}{}", tool.name))).collect();
    let allow_tool_references = tools.iter().any(|tool| tool.defer_loading) || server_tools.iter().any(is_anthropic_tool_search);
    let turns = frames(body.at("messages"), &names, Some(&available), allow_tool_references)?;
    let Some(last_turn) = turns.last() else { return Err(PlanError::api("The conversation is empty.")) };
    let queried = last_turn.at("message").at("content").clone();
    let tool_references = collect_tool_reference_results(&turns);
    let system = system_text(body.at("system"));
    let relay_opts = Queried {
        system_prompt: Some(system.clone()),
        one_shot: false,
        tool_references: (!tool_references.is_empty()).then_some(tool_references),
        on_dispatch: opts.on_dispatch.clone(),
        cache_ttl: opts.cache_ttl.clone(),
    };
    scratch::make_dir(&opts.cwd, false).map_err(|error| PlanError::api(error.to_string()))?;
    let extra = extra_body(body, &tools);
    let max_tokens = body.whole("max_tokens").filter(|max| *max > 0).unwrap_or(0);
    let effort = body.at("output_config").text("effort");
    let tmp = opts.tmp.clone().or_else(|| run_files(&opts.cwd)).unwrap_or_default();
    let wh = Where { file: opts.file.clone(), env: opts.env.clone(), cwd: opts.cwd.clone(), tmp: tmp.clone() };
    let shape: Option<Outline> = (opts.pool.is_some() || opts.thinking_models.is_some()).then(|| {
        let basis = Basis { system: &system, model, effort, max_tokens, extra: &extra, fast_mode: opts.fast_mode };
        outline(&basis, &turns, opts.thinking_models.as_deref())
    });
    let mut track = match (&opts.thinking_models, &shape) {
        (Some(models), Some(shape)) => shape.marks.last().map(|mark| ThinkingTracker::new(models.clone(), mark.clone())),
        _ => None,
    };

    let mut made = Made::default();
    let result = run(
        opts,
        sink,
        &Plan {
            model,
            names: &names,
            tools: &tools,
            turns: &turns,
            queried,
            system: &system,
            relay_opts,
            extra: &extra,
            max_tokens,
            effort,
            wh: &wh,
            tmp: &tmp,
            shape: shape.as_ref(),
        },
        &mut made,
        &mut track,
    )
    .await;
    // Whatever the turn made goes now, before its answer is given.
    drop(made);
    result
}

/// What a request comes to once it is read.
struct Plan<'a> {
    model: &'a str,
    names: &'a ToolNames,
    tools: &'a [ListedTool],
    turns: &'a [Value],
    queried: Value,
    system: &'a str,
    relay_opts: Queried,
    extra: &'a Value,
    max_tokens: i64,
    effort: Option<&'a str>,
    wh: &'a Where,
    tmp: &'a Path,
    shape: Option<&'a Outline>,
}

/// Tells a waiting run the request that follows this one, as far as it is known. Never the request's failure.
struct TellNext {
    pool: ClaudePool,
    wh: Where,
    request: Option<Arc<TellRequest>>,
}

impl TellNext {
    fn go(&mut self) {
        if let Some(request) = self.request.take() {
            self.pool.tell_ahead(&self.wh, request);
        }
    }
}

async fn run(opts: &TurnOptions, sink: &mut dyn TurnSink, plan: &Plan<'_>, made: &mut Made, track: &mut Option<ThinkingTracker>) -> Result<(), PlanError> {
    let pool = opts.pool.as_ref();
    let model = plan.model;
    let mut active_relay: Option<ClaudeRelay> = match &opts.relay {
        RelayChoice::Off => None,
        RelayChoice::Use(relay) => Some(relay.clone()),
        RelayChoice::Default => pool.and_then(|pool| pool.relay().cloned()),
    };
    made.relay = active_relay.clone();
    if let Some(pool) = pool {
        made.pool = Some((pool.clone(), Where { tmp: run_files(&plan.wh.cwd).unwrap_or_else(|| plan.wh.tmp.clone()), ..plan.wh.clone() }, model.to_owned()));
    }
    // The tool server's address for this request, opened when a run has to be told of it. A run that
    // was told the request ahead of time was given its own.
    let mut listed = false;

    if let Some(relay) = &active_relay {
        relay.start().await.map_err(|error| PlanError::api(error.to_string()))?;
    }
    // The request goes to a run that has finished starting, and another is started in its place. When none is ready the
    // request gets a run of its own: its reply begins as soon as it can, and may be stopped in the middle by that run's startup.
    let mut tell_next: Option<TellNext> = None;
    let mut waiting: Option<Arc<Run>> = None;
    if let (Some(pool), Some(shape)) = (pool, plan.shape) {
        pool.ensure(plan.wh, model);
        if pool.follows(shape) {
            let request = TellRequest {
                system: plan.system.to_owned(),
                tools: plan.tools.to_vec(),
                extra: plan.extra.clone(),
                effort: plan.effort.map(str::to_owned),
                max_tokens: plan.max_tokens,
                model: model.to_owned(),
                fast_mode: opts.fast_mode,
                bridge: opts.bridge.clone(),
                shape: shape.clone(),
            };
            tell_next = Some(TellNext { pool: pool.clone(), wh: plan.wh.clone(), request: Some(Arc::new(request)) });
        }
        waiting = pool.take_ready(plan.wh, &opts.signal, shape).await?;
    }

    // How many of the turns the run has been told already.
    let mut fed = 0;
    let mut have_run = false;
    let mut own_dir = false;
    if let (Some(run), Some(pool)) = (waiting, pool) {
        let handle = Arc::new(Handle::Waiting(run.clone()));
        made.handle = Some(handle.clone());
        made.run_id = run.run_id().map(str::to_owned);
        made.stop_on = Some(stop_on(&opts.signal, handle));
        let taken = async {
            if run.was_told() {
                // It was told this request ahead of time, all but the turns since. When it is still being told, that is
                // waited for: it began before the request came.
                let told = run.told(opts.handover).await;
                let Some(told) = told.filter(|told| told.taken_in) else { return Err(PlanError::api("Claude Code didn't take the request.")) };
                made.endpoint = told.endpoint;
                fed = told.count;
            } else {
                // The run that takes its place starts now, so it has the length of this reply to get ready: the runtime's
                // next request (after a tool call) often follows within seconds.
                pool.ensure(plan.wh, model);
                if !listed {
                    listed = true;
                    if !plan.tools.is_empty() {
                        made.endpoint = Some(opts.bridge.open(plan.tools).await?);
                    }
                }
                let handing = HandOver {
                    system: plan.system,
                    endpoint: made.endpoint.as_ref(),
                    extra: plan.extra,
                    effort: plan.effort,
                    max_tokens: plan.max_tokens,
                    model,
                    fast_mode: opts.fast_mode,
                    within: opts.handover,
                };
                hand_over(run.proc(), run.model(), &handing).await?;
            }
            if let (Some(id), Some(relay)) = (run.run_id(), &active_relay) {
                relay.set_queried(id, plan.queried.clone(), plan.relay_opts.clone());
            }
            Ok::<(), PlanError>(())
        }
        .await;
        match taken {
            Ok(()) => have_run = true,
            Err(_) if opts.signal.is_cancelled() => return Err(PlanError::cancelled()),
            Err(_) => {
                // It couldn't take the request: it is ended, and a run is started for the request as before.
                pool.end(&run, run.was_told());
                if let Some(stop) = made.stop_on.take() {
                    stop.abort();
                }
                made.handle = None;
                made.run_id = None;
                fed = 0;
            }
        }
    }

    if !have_run {
        if !listed {
            listed = true;
            if !plan.tools.is_empty() {
                made.endpoint = Some(opts.bridge.open(plan.tools).await?);
            }
        }
        let _ = listed;
        if active_relay.is_none() && !matches!(opts.relay, RelayChoice::Off) {
            let own = ClaudeRelay::new(opts.log.clone(), Env::new());
            own.start().await.map_err(|error| PlanError::api(error.to_string()))?;
            made.own_relay = Some(own.clone());
            made.relay = Some(own.clone());
            active_relay = Some(own);
        }
        // On the data folder's disk, never the temporary folder (often memory with a per-user quota).
        let dir = match write_files(plan, opts, made.endpoint.as_ref()) {
            Ok(dir) => dir,
            Err(failure) => return Err(failure),
        };
        made.dir = Some(dir.clone());
        own_dir = true;
        let files = RunFiles {
            system: Some(dir.join("system.md").to_string_lossy().into_owned()),
            mcp: dir.join("mcp.json").to_string_lossy().into_owned(),
            session_id: session_id_for(plan.system, plan.turns.first()),
            settings: Some(dir.join("settings.json").to_string_lossy().into_owned()),
        };
        let args = cli_args(model, &files, None);
        let mut environment = run_environment(&opts.env, Some(&plan.tmp.to_string_lossy()), WINDOWS);
        if let Some(relay) = active_relay.as_ref().filter(|relay| relay.base_url().is_some()) {
            let opened =
                relay.open_run(opts.env.get("ANTHROPIC_BASE_URL").map(String::as_str), Some(&opts.env)).map_err(|error| PlanError::api(error.to_string()))?;
            made.run_id = Some(opened.run_id.clone());
            relay.set_queried(&opened.run_id, plan.queried.clone(), plan.relay_opts.clone());
            environment.insert("ANTHROPIC_BASE_URL".to_owned(), opened.url);
        }
        if let Some((name, value)) = thinking_level(plan.effort) {
            environment.insert(name.to_owned(), value);
        }
        // The most the model may write, as the runtime set it.
        if plan.max_tokens != 0 {
            environment.insert("CLAUDE_CODE_MAX_OUTPUT_TOKENS".to_owned(), plan.max_tokens.to_string());
        }
        let command = cli_launch(&opts.file, &args, &environment, WINDOWS, std::env::var("SystemRoot").ok().as_deref()).map_err(PlanError::api)?;
        let mut launch = Launch { command, cwd: opts.cwd.clone(), env: environment };
        if let Some(launcher) = &opts.launcher {
            launch = launcher(launch);
        }
        let proc = Proc::spawn_bounded(&launch, opts.queue_bytes).map_err(|error| start_failure(&opts.file, &error))?;
        let handle = Arc::new(Handle::Own(proc));
        made.handle = Some(handle.clone());
        made.stop_on = Some(stop_on(&opts.signal, handle));
    }
    if let Some(pool) = pool {
        pool.count(if own_dir {
            Served::Own
        } else if fed > 0 {
            Served::Ahead
        } else {
            Served::Handed
        });
    }
    let Some(handle) = made.handle.clone() else { return Err(PlanError::api("No run of Claude Code was started.")) };
    let proc = handle.proc();
    // The next thing Claude Code says, or none when it is done. A run has no silence limit.
    let said = |ended: &str| PlanError::api(format!("Claude Code stopped {ended}.{}", last_said(&proc.stderr())));

    for (index, frame) in plan.turns.iter().enumerate() {
        // A run that was told the request ahead of time has these already.
        if index < fed {
            continue;
        }
        let last = index == plan.turns.len() - 1;
        let replayed = frame.at("type") == "user" && !last;
        // Every turn but the last goes as it is replayed, which the outline has written out already.
        let line = match plan.shape {
            Some(shape) if !last => shape.lines[index].clone(),
            _ => {
                let mut frame = frame.clone();
                if replayed {
                    frame.put("shouldQuery", false);
                }
                stringify(&frame)
            }
        };
        proc.write_line(&line).await;
        if !replayed {
            continue;
        }
        // A turn that is only replayed is answered with a result that took no model turn.
        loop {
            let ack = proc.next(None).await?;
            if opts.signal.is_cancelled() {
                return Err(PlanError::cancelled());
            }
            let Some(ack) = ack else { return Err(said("while it was reading the conversation")) };
            if ack.text("type") != Some("result") {
                continue;
            }
            if ack.number("num_turns") != Some(0.0) || truthy(ack.at("is_error")) {
                return Err(PlanError::api("This Claude Code can't be given a conversation to continue. Update Claude Code and try again."));
            }
            break;
        }
    }
    proc.end_input().await;
    if let Some(pool) = pool {
        // The request is on its way. A run takes the place of the one that answers it; and when the request brought a tool's
        // result, the turn is calling tools and another request is likely to follow, so a waiting run is told now all that is
        // known of that one. It has the length of this reply to take it in.
        pool.ensure(plan.wh, model);
        if plan.queried.as_array().is_some_and(|content| content.iter().any(|block| block.at("type") == "tool_result"))
            && let Some(next) = tell_next.as_mut()
        {
            next.go();
        }
    }

    let mut began = false;
    let mut called = false;
    let mut stopped = false;
    let mut wrong: Option<PlanError> = None;
    loop {
        tokio::select! {
            biased;
            () = opts.signal.cancelled() => return Err(PlanError::cancelled()),
            () = sink.room() => {}
        }
        let event = proc.next(None).await?;
        if opts.signal.is_cancelled() {
            return Err(PlanError::cancelled());
        }
        let Some(event) = event else { break };
        let kind = event.text("type");
        if kind == Some("stream_event") && truthy(event.at("event")) {
            // Only the first model turn is the reply. Nothing after it is passed on.
            if stopped {
                continue;
            }
            let mut native = event.at("event").clone();
            if native.at("type") == "content_block_start"
                && native.at("content_block").at("type") == "tool_use"
                && let Some(name) = native.at("content_block").text("name").map(|name| plan.names.called(name))
            {
                native.object_mut("content_block").insert("name".to_owned(), json!(name));
            }
            began = true;
            if let Some(track) = track.as_mut() {
                track.take(&native);
            }
            sink.emit(native.clone());
            if native.at("type") == "content_block_start" && native.at("content_block").at("type") == "tool_use" {
                // The reply calls a tool, so a request with its result follows.
                called = true;
                if let Some(next) = tell_next.as_mut() {
                    next.go();
                }
            }
            if native.at("type") == "message_stop" {
                stopped = true;
                break;
            }
        } else if kind == Some("assistant") && (truthy(event.at("error")) || truthy(event.at("message").at("error"))) {
            let detail =
                event.at("message").list("content").iter().map(|block| joined_text(block.get("text")).unwrap_or_default()).collect::<Vec<_>>().join("\n");
            let code = if event.at("error").is_null() { event.at("message").at("error") } else { event.at("error") };
            wrong = Some(failure(code.as_str(), js::trim(&detail)));
        } else if kind == Some("result") && truthy(event.at("is_error")) && !began && wrong.is_none() {
            wrong = Some(failure(None, event.at("result").as_str().unwrap_or("")));
        }
    }
    if !stopped {
        return Err(wrong.unwrap_or_else(|| said(if began { "in the middle of its reply" } else { "before it answered" })));
    }
    sink.ended();
    // No tool was called: no request follows at once, and the run that was told one is let go.
    if let (Some(pool), Some(shape)) = (pool, plan.shape)
        && !called
    {
        pool.release(shape);
    }
    if sink.wants_report() {
        // Claude Code ends its run with a result that names each model's limits. The answer has gone out already; this only
        // listens for a moment, and nothing here can fail the request.
        let until = Instant::now() + opts.report_for;
        let mut left = opts.report_for;
        while !left.is_zero() && !opts.signal.is_cancelled() {
            match proc.next(Some(left)).await {
                Ok(Some(event)) => {
                    if event.at("type") == "result" {
                        if let Some(usage) = event.get("modelUsage").filter(|usage| usage.is_object() || usage.is_array()) {
                            sink.report(usage.clone());
                        }
                        break;
                    }
                }
                // It said nothing in time: the limits stay as they were known.
                _ => break,
            }
            left = until.saturating_duration_since(Instant::now());
        }
    }
    Ok(())
}

/// Kills the process when the person's Stop comes.
fn stop_on(signal: &CancellationToken, handle: Arc<Handle>) -> AbortHandle {
    let signal = signal.clone();
    tokio::spawn(async move {
        signal.cancelled().await;
        handle.proc().kill();
    })
    .abort_handle()
}

/// Writes a run's own files: the prompt, the tool list and the settings. A full disk is said plainly (a 507).
fn write_files(plan: &Plan<'_>, opts: &TurnOptions, endpoint: Option<&Arc<dyn Endpoint>>) -> Result<PathBuf, PlanError> {
    let base = plan.tmp;
    let written = (|| -> std::io::Result<PathBuf> {
        scratch::make_dir(base, true)?;
        let dir = scratch::make_temp_dir(base, "botkins-claude-")?;
        // The folder goes with the turn however this ends, so it is named to the caller only when whole.
        let files = (|| -> std::io::Result<()> {
            scratch::write_private(&dir.join("system.md"), plan.system.as_bytes())?;
            // The tool server's address and its one-time secret travel in a file, not on the command line.
            let servers = match endpoint {
                Some(endpoint) => json!({ TOOL_SERVER: { "type": "http", "url": endpoint.url(), "headers": endpoint.headers() } }),
                None => Value::Object(Map::new()),
            };
            scratch::write_private(&dir.join("mcp.json"), stringify(&json!({ "mcpServers": servers })).as_bytes())?;
            let mut settings = Map::new();
            if opts.fast_mode {
                settings.insert("fastMode".to_owned(), json!(true));
            }
            settings.insert("env".to_owned(), json!({ "CLAUDE_CODE_EXTRA_BODY": stringify(plan.extra) }));
            scratch::write_private(&dir.join("settings.json"), stringify(&Value::Object(settings)).as_bytes())
        })();
        match files {
            Ok(()) => Ok(dir),
            Err(error) => {
                let _ = std::fs::remove_dir_all(&dir);
                Err(error)
            }
        }
    })();
    written.map_err(|error| {
        // A full disk or quota is said plainly.
        let folder = format!("{}/", base.to_string_lossy());
        let problem = disk::is_write_failure(&error)
            .then(|| opts.disk.as_ref().and_then(|report| report(&error, &folder, "Claude Code runs")).or_else(|| disk::problem_of(&error, &folder)))
            .flatten();
        match problem {
            Some(problem) => PlanError::new(507, "api_error", disk::describe(&problem)),
            None => PlanError::api(error.to_string()),
        }
    })
}
