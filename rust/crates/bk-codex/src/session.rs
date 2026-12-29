//! One chat on a Codex thread. A Botkins session is a thread; its turns are Codex's turns, its
//! approvals are Botkins' cards, and Botkins' own tools reach it over the tool bridge.

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Weak,
        atomic::{AtomicBool, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use bk_gateway::chatgpt::tier_rejected;
use bk_next::{
    agents::{AgentSession, Desk, desk},
    bridge::{BridgeCall, IDLE},
    failure::{Failure, Outcome, PROVIDER_EXIT, SESSION_LOST, TURN_TIMEOUT, missing_conversation},
    inventory::{ServerView, build_inventory},
    liveness::{self, PROBE, QUIET_CHECK},
    session::{Message, earlier_conversation},
    skills,
    usage::usage_data,
};
use bk_plans::providers::codex::fast_modes;
use bk_proto::session::{Opened, Send as SendParams, Sent, Spec, Told, ToolAnswer, ToolCard};
use parking_lot::Mutex;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use tokio::{
    sync::{mpsc, oneshot},
    time::{Instant, sleep_until},
};
use tokio_util::sync::CancellationToken;

use crate::{
    Shared, SignIn,
    server::{Answer, Heard, Link, Route, failed, refusal},
    wire::{self, BRIDGE, text},
};

mod side;

/// How long a thread or a turn may take to start: Codex starts the thread's MCP servers then.
const START: Duration = Duration::from_secs(120);
/// How long a stopped turn is given to end by itself.
const STOP_GRACE: Duration = Duration::from_secs(10);

#[derive(Clone)]
struct Thread {
    id: String,
    link: Arc<Link>,
    signature: String,
}

/// A call of Botkins' own that Codex reported, to tie the call on the bridge to its step.
struct Own {
    id: String,
    tool: String,
    input: Value,
    claimed: bool,
}

struct Running {
    turn: String,
    stop: CancellationToken,
    codex: Option<String>,
    own: Vec<Own>,
    /// Messages added to the turn that the model doesn't have yet.
    added: usize,
}

#[derive(Default)]
struct State {
    model: Map<String, Value>,
    mode: String,
    thread: Option<Thread>,
    /// The conversation a new thread hasn't heard, told once with the next message.
    lost: String,
    /// Token totals as Codex last reported them for the thread.
    total: Option<Value>,
    todos: Option<Value>,
    running: Option<Running>,
    last_turn: String,
}

pub(crate) struct Session {
    pub(crate) shared: Arc<Shared>,
    desk: Desk,
    spec: Spec,
    id: String,
    bridge: String,
    skills: skills::Support,
    metered: bool,
    state: Mutex<State>,
    working: AtomicBool,
    starting: tokio::sync::Mutex<()>,
    me: Weak<Session>,
}

/// What a turn has heard so far.
#[derive(Default)]
struct Progress {
    /// Codex has said that the turn's own message is with the model.
    asked: bool,
    text: Vec<(String, String)>,
    items: HashMap<String, Value>,
    /// Calls that may change something and have no result yet, in the order they began.
    open: Vec<String>,
    /// Calls that wait for a person, or were turned down: they haven't run.
    held: Arc<Mutex<HashSet<String>>>,
    failure: String,
    baseline: Option<Value>,
    requests: Vec<Value>,
    speed: Option<String>,
    duration: Option<u64>,
}

struct Ended {
    status: String,
    error: String,
}

/// Starts a turn at the speed tier asked for, and without one when Codex doesn't take it. Answers
/// Codex's answer and the speed the turn has.
async fn begin(link: &Link, body: Value, tier: Option<(String, String)>, stop: &CancellationToken) -> Outcome<(Value, Option<String>)> {
    let with = |tier: Option<&str>| {
        let mut body = body.clone();
        // Null clears a tier set on this thread before.
        body["serviceTier"] = json!(tier);
        body
    };
    let mut speed = tier.as_ref().map(|(_, speed)| speed.clone());
    let started = match link.request("turn/start", with(tier.as_ref().map(|(tier, _)| tier.as_str())), START).await {
        Ok(started) => started,
        Err(error) if !stop.is_cancelled() && tier_rejected(&error.message) => {
            speed = None;
            let lower = error.message.to_lowercase();
            let unknown = ["unknown field", "unrecognized field", "unrecognized parameter"].iter().any(|words| lower.contains(words));
            let again = if unknown {
                body.clone()
            } else if tier.is_some() {
                with(None)
            } else {
                return Err(failed(error));
            };
            link.request("turn/start", again, START).await.map_err(failed)?
        }
        Err(error) => return Err(failed(error)),
    };
    Ok((started, speed))
}

fn told_text(progress: &Progress) -> String {
    progress.text.iter().map(|(_, text)| text.trim()).filter(|text| !text.is_empty()).collect::<Vec<_>>().join("\n\n")
}

/// The chat from the first message that was sent after the one the thread answered last: what it
/// hasn't heard. A message is known by when it was sent, as the history can lose its front.
fn since(history: &[Value], seen: i64) -> &[Value] {
    let unheard = history.iter().position(|message| message["role"] == "user" && message["time"].as_i64().is_some_and(|time| time > seen));
    &history[unheard.unwrap_or(history.len())..]
}

fn joined(value: &Value) -> String {
    value.as_array().into_iter().flatten().filter_map(Value::as_str).collect::<Vec<_>>().join("\n\n")
}

impl Session {
    pub(crate) fn new(shared: Arc<Shared>, desk: Desk, spec: Spec, sign_in: &SignIn) -> Arc<Self> {
        let id = spec.session_id.clone();
        let hash = hex_of(Sha256::digest(id.as_bytes()).as_slice());
        let state = State { model: spec.model.clone(), mode: "interactive".into(), ..State::default() };
        let skills = skills::support(&spec);
        Arc::new_cyclic(|me| Session {
            shared,
            desk,
            bridge: format!("codex-{}", &hash[..16]),
            skills,
            metered: matches!(sign_in, SignIn::Metered(_)),
            id,
            spec,
            state: Mutex::new(state),
            working: AtomicBool::new(false),
            starting: tokio::sync::Mutex::new(()),
            me: me.clone(),
        })
    }

    fn key(&self) -> String {
        format!("codex:{}", self.id)
    }

    fn emit(&self, turn: &str, kind: &str, data: Value, id: Option<String>) {
        self.desk.workspace.event(Told { session_id: self.id.clone(), turn: turn.to_owned(), kind: kind.to_owned(), data, id, agent_id: None });
    }

    fn model_name(&self) -> String {
        self.state.lock().model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned()
    }

    fn tools(&self) -> Vec<ToolCard> {
        self.spec.tools.iter().chain(&self.skills.tools).cloned().collect()
    }

    /// The MCP servers of the chat as Codex's configuration has them.
    async fn servers(&self) -> Map<String, Value> {
        let servers = self.desk.mcp_servers(&self.id, &self.spec).await;
        servers.iter().filter(|(name, _)| *name != BRIDGE).map(|(name, server)| (format!("mcp_servers.{name}"), wire::mcp_server(server))).collect()
    }

    /// The settings a thread is started or resumed with.
    async fn thread_params(&self) -> Value {
        let spec = &self.spec;
        let endpoint = self.desk.bridge.open(&self.bridge, self.tools(), (!spec.temporary).then(|| self.key()).as_deref());
        // A source check never leaves the read-only sandbox, whatever it was given.
        let settings = wire::approval(if spec.sources_only { "ask" } else { &spec.approval });
        let mut config = self.servers().await;
        // A teammate's whole turn can run behind one tool call.
        config.insert(
            format!("mcp_servers.{BRIDGE}"),
            json!({"url": endpoint.url, "http_headers": {"Authorization": endpoint.authorization()}, "tool_timeout_sec": 900}),
        );
        if spec.sources_only {
            for key in ["features.shell_tool", "features.unified_exec", "features.multi_agent", "features.apps", "features.plugins", "features.computer_use"] {
                config.insert(key.into(), json!(false));
            }
            config.insert("web_search".into(), json!("disabled"));
        } else {
            if let Some(bot) = spec.bot_id.as_deref().filter(|bot| !bot.is_empty()) {
                config.insert("shell_environment_policy.set.BOTKINS_BOT_ID".into(), json!(bot));
            }
            for (key, value) in spec.shell_home.as_object().into_iter().flatten() {
                config.insert(format!("shell_environment_policy.set.{key}"), value.clone());
            }
        }
        json!({
            "model": self.model_name(),
            "cwd": spec.folder,
            "approvalPolicy": settings.policy,
            "approvalsReviewer": settings.reviewer,
            "sandbox": settings.sandbox,
            "baseInstructions": wire::BASE_INSTRUCTIONS,
            "config": config,
            "developerInstructions": desk::preamble(spec, &self.skills),
        })
    }

    async fn history(&self) -> Vec<Value> {
        let history = self.desk.workspace.history(&self.id).await.unwrap_or_default();
        history.into_iter().filter(|message| message.get("modelSwitch").is_none()).collect()
    }

    /// The conversation's thread: the one it had, or a new one that is told what was said before.
    async fn thread(&self) -> Outcome<Thread> {
        let _one = self.starting.lock().await;
        if let Some(thread) = self.state.lock().thread.clone().filter(|thread| !thread.link.rpc.is_closed()) {
            return Ok(thread);
        }
        let link = self.shared.link().await?;
        let params = self.thread_params().await;
        let spec = &self.spec;
        let signature = hex_of(Sha256::digest(json!([spec.folder, params["developerInstructions"], params["config"]]).to_string().as_bytes()).as_slice());
        let known = (spec.established && !spec.temporary).then(|| self.shared.store.get(&self.id)).flatten();
        let mut resumed = None;
        if let Some(record) = &known
            && let Some(thread) = text(record, "ref")
        {
            self.shared.take_up(thread, &signature).await;
            let mut body = params.clone();
            body["threadId"] = json!(thread);
            body["excludeTurns"] = json!(true);
            for tries in 0.. {
                match link.request("thread/resume", body.clone(), START).await {
                    Ok(answer) => resumed = text(&answer["thread"], "id").map(str::to_owned),
                    // A thread that was just unloaded takes a moment to close; Codex says to ask again.
                    Err(error) if tries < 40 && error.message.to_lowercase().contains("is closing") => {
                        tokio::time::sleep(Duration::from_millis(250)).await;
                        continue;
                    }
                    Err(error) if missing_conversation(&error.message) => self.shared.store.delete(&self.id),
                    Err(error) => return Err(failed(error)),
                }
                break;
            }
        }
        let mut lost = String::new();
        let id = match resumed {
            Some(id) => {
                // Turns that another model answered since are not in the thread.
                if let Some(seen) = known.as_ref().and_then(|record| record["through"].as_i64()) {
                    lost = earlier_conversation(since(&self.history().await, seen));
                }
                id
            }
            None => {
                let mut body = params;
                body["serviceName"] = json!("botkins");
                if spec.temporary {
                    body["ephemeral"] = json!(true);
                }
                let answer = link.request("thread/start", body, START).await.map_err(failed)?;
                let id = text(&answer["thread"], "id").ok_or_else(|| Failure::new("Codex didn't start a conversation."))?.to_owned();
                if spec.established && spec.has_replies {
                    lost = earlier_conversation(&self.history().await);
                }
                if !spec.temporary {
                    self.shared.store.set(&self.id, json!({"ref": id, "turns": []}));
                }
                id
            }
        };
        let thread = Thread { id, link, signature };
        let mut state = self.state.lock();
        state.lost = lost;
        state.total = None;
        state.thread = Some(thread.clone());
        Ok(thread)
    }

    /// The speed tier that Codex names for the chat's fast mode.
    async fn tier(&self, link: &Link) -> Option<(String, String)> {
        let (model, speed) = {
            let state = self.state.lock();
            let speed = state.model.get("fastMode").and_then(Value::as_str).filter(|speed| !speed.is_empty() && *speed != "off")?.to_owned();
            (state.model.get("model").and_then(Value::as_str).unwrap_or_default().to_owned(), speed)
        };
        let listed = link.request("model/list", json!({}), Duration::from_secs(30)).await.ok()?;
        let entry = listed["data"].as_array()?.iter().find(|entry| text(entry, "model").or_else(|| text(entry, "id")) == Some(&model))?.clone();
        let tier = fast_modes(&entry).get(&speed)?.as_str()?.to_owned();
        Some((tier, speed))
    }

    async fn start_turn(&self, thread: &Thread, params: &SendParams, stop: &CancellationToken) -> Outcome<(Value, Option<String>)> {
        let message = Message::from_map(&params.message);
        let tier = self.tier(&thread.link).await;
        let (body, settings) = {
            let state = self.state.lock();
            let plan = state.mode == "plan";
            let settings = wire::approval(if plan || self.spec.sources_only { "ask" } else { &self.spec.approval });
            let mut prompt = message.prompt.clone();
            // Codex has no plan mode here: its read-only sandbox keeps the promise, and it is told.
            if plan {
                prompt = format!("{}\n\n{prompt}", wire::PLAN_MODE);
            }
            if !state.lost.is_empty() {
                prompt = format!("{}\n\n{prompt}", state.lost);
            }
            let mut body = json!({
                "threadId": thread.id,
                "input": wire::input(&prompt, &message),
                "model": state.model.get("model"),
                "effort": state.model.get("reasoningEffort"),
                // Reasoning only streams when a summary is asked for.
                "summary": "auto",
            });
            if let Some(schema) = &self.spec.output_schema {
                body["outputSchema"] = schema.clone();
            }
            (body, settings)
        };
        let mut body = body;
        body["approvalPolicy"] = settings.policy;
        body["approvalsReviewer"] = json!(settings.reviewer);
        body["sandboxPolicy"] = settings.sandbox_policy;
        begin(&thread.link, body, tier, stop).await
    }

    fn interrupt(&self, thread: &Thread) {
        let turn = self.state.lock().running.as_ref().and_then(|running| running.codex.clone());
        let (link, id) = (thread.link.clone(), thread.id.clone());
        if let Some(turn) = turn {
            tokio::spawn(async move {
                let _ = link.request("turn/interrupt", json!({"threadId": id, "turnId": turn}), STOP_GRACE).await;
            });
        }
    }

    /// Looks after a quiet turn: it ends only when Codex no longer runs it.
    fn watch(&self, thread: &Thread, turn: &str, dead: mpsc::UnboundedSender<Failure>) -> Arc<liveness::Quiet> {
        let (link, id) = (thread.link.clone(), thread.id.clone());
        let probe: liveness::Probe = Arc::new(move || {
            let (link, id) = (link.clone(), id.clone());
            Box::pin(async move {
                if link.rpc.is_closed() {
                    return Err(Failure::coded(PROVIDER_EXIT, "The Codex CLI stopped."));
                }
                let answer = match link.request("thread/read", json!({"threadId": id, "includeTurns": false}), Duration::from_secs(15)).await {
                    Ok(answer) => answer,
                    Err(error) if missing_conversation(&error.message) => {
                        return Err(Failure::coded(SESSION_LOST, "Codex no longer has this conversation."));
                    }
                    Err(_) => return Ok(false),
                };
                match answer.pointer("/thread/status/type").and_then(Value::as_str) {
                    Some("idle" | "notLoaded") => Err(Failure::coded(SESSION_LOST, "Codex stopped working on this reply without finishing it.")),
                    status => Ok(status == Some("active")),
                }
            })
        });
        let (workspace, session, run) = (self.desk.workspace.clone(), self.id.clone(), turn.to_owned());
        let checked: liveness::OnCheck = Arc::new(move |status, started| workspace.live_check(&session, &run, status, started));
        liveness::watch_quiet(QUIET_CHECK, PROBE, probe, Some(checked), move |failure| {
            let _ = dead.send(failure);
        })
    }

    async fn turn(&self, params: &SendParams, stop: &CancellationToken) -> Outcome<Sent> {
        let run = params.turn.as_str();
        let thread = tokio::select! {
            _ = stop.cancelled() => return Ok(Sent::default()),
            thread = self.thread() => thread?,
        };
        let mut route = thread.link.route(&thread.id);
        // Stop was pressed while the thread was starting: the turn never begins.
        if stop.is_cancelled() {
            return Ok(Sent::default());
        }
        let mut progress = Progress { baseline: self.state.lock().total.clone(), ..Progress::default() };
        let (dead, mut died) = mpsc::unbounded_channel();
        let quiet = self.watch(&thread, run, dead);
        let ended = self.follow(&thread, &mut route, &mut progress, params, stop, &quiet, &mut died).await;
        quiet.stop();
        self.used(&thread, run, &progress);
        let said = told_text(&progress);
        match ended {
            Ok(Some(ended)) if ended.status == "failed" => {
                let words = if ended.error.is_empty() { &progress.failure } else { &ended.error };
                Err(Failure::new(if words.is_empty() { "ChatGPT couldn't finish this reply." } else { words }))
            }
            Ok(_) => {
                if !self.spec.temporary {
                    // What was just answered, and so how far the thread has heard the chat.
                    let history = self.history().await;
                    let asked = history.iter().rev().find(|message| message["role"] == "user").and_then(|message| message["time"].as_i64());
                    if let Some(asked) = asked {
                        self.shared.store.update(&self.id, |record| record["through"] = json!(asked));
                    }
                }
                Ok(Sent { text: said, stop_reason: None })
            }
            Err(failure) => {
                if failure.code.as_deref() != Some(PROVIDER_EXIT) {
                    self.interrupt(&thread);
                }
                Err(self.lost_calls(run, &progress, failure))
            }
        }
    }

    /// Follows a turn to its end. None: it was stopped and Codex didn't say that it ended.
    #[allow(clippy::too_many_arguments)]
    async fn follow(
        &self,
        thread: &Thread,
        route: &mut Route,
        progress: &mut Progress,
        params: &SendParams,
        stop: &CancellationToken,
        quiet: &liveness::Quiet,
        died: &mut mpsc::UnboundedReceiver<Failure>,
    ) -> Outcome<Option<Ended>> {
        let run = params.turn.as_str();
        let mut exited = thread.link.rpc.exited();
        let deadline = params.timeout_ms.filter(|limit| *limit > 0).map(|limit| Instant::now() + Duration::from_millis(limit));
        let mut grace = None;
        let mut started = false;
        let start = self.start_turn(thread, params, stop);
        tokio::pin!(start);
        loop {
            tokio::select! {
                biased;
                heard = route.heard.recv() => {
                    quiet.touch();
                    match heard {
                        Some(Heard::Told { method, params }) => {
                            if let Some(ended) = self.told(progress, run, stop, &method, &params).await {
                                return Ok(Some(ended));
                            }
                        }
                        Some(Heard::Asked { method, params, answer }) => self.asked(progress, run, stop, method, params, answer),
                        None => return Err(Failure::coded(PROVIDER_EXIT, "The Codex CLI stopped.")),
                    }
                }
                answer = &mut start, if !started => {
                    let (answer, speed) = answer?;
                    started = true;
                    progress.speed = speed;
                    let turn = text(&answer["turn"], "id").ok_or_else(|| Failure::new("Codex didn't start a reply."))?.to_owned();
                    if let Some(running) = self.state.lock().running.as_mut() {
                        running.codex = Some(turn.clone());
                    }
                    // Codex has the transcript in its thread now.
                    self.state.lock().lost.clear();
                    if !self.spec.temporary {
                        // The turn's id is where a fork of the chat stops.
                        self.shared.store.update(&self.id, |record| {
                            let mut turns = record["turns"].as_array().cloned().unwrap_or_default();
                            turns.push(json!(turn));
                            let over = turns.len().saturating_sub(400);
                            record["turns"] = Value::Array(turns.split_off(over));
                        });
                    }
                    self.emit(run, "user.message", json!({}), Some(turn));
                    if stop.is_cancelled() {
                        self.interrupt(thread);
                    } else {
                        self.desk.workspace.steerable(&self.id, run, true);
                    }
                }
                _ = stop.cancelled(), if grace.is_none() => {
                    grace = Some(Instant::now() + STOP_GRACE);
                    self.interrupt(thread);
                }
                _ = sleep_until(grace.unwrap_or_else(Instant::now)), if grace.is_some() => return Ok(None),
                _ = async { let _ = exited.wait_for(Option::is_some).await; } => {
                    // What it had still said is heard first.
                    while let Ok(heard) = route.heard.try_recv() {
                        if let Heard::Told { method, params } = heard
                            && let Some(ended) = self.told(progress, run, stop, &method, &params).await
                        {
                            return Ok(Some(ended));
                        }
                    }
                    if stop.is_cancelled() {
                        return Ok(None);
                    }
                    return Err(Failure::coded(PROVIDER_EXIT, "The Codex CLI stopped."));
                }
                Some(failure) = died.recv() => return Err(failure),
                _ = sleep_until(deadline.unwrap_or_else(Instant::now)), if deadline.is_some() => {
                    return Err(Failure::coded(TURN_TIMEOUT, "ChatGPT didn't finish in time."));
                }
            }
        }
    }

    /// A turn that ended with a call open names it, and isn't sent again by itself.
    fn lost_calls(&self, run: &str, progress: &Progress, failure: Failure) -> Failure {
        let held = progress.held.lock().clone();
        let mut named = None;
        for id in &progress.open {
            let ran = !held.contains(id);
            let message = if ran { "Codex stopped before this had a result. It may have been done." } else { "Not approved." };
            self.emit(run, "tool.execution_complete", json!({"toolCallId": id, "success": false, "error": {"message": message}}), None);
            if ran && named.is_none() {
                named = progress.items.get(id).map(wire::known_as);
            }
        }
        match named {
            // No code: what may have changed something is the person's to check before it is sent again.
            Some(what) => Failure::new(format!(
                "Codex stopped before “{what}” had a result. It may have been done. Check that first, then send the message again if it is still needed."
            )),
            None => failure,
        }
    }

    /// One thing Codex said of the thread. Answers how the turn ended, when it did.
    async fn told(&self, progress: &mut Progress, run: &str, stop: &CancellationToken, method: &str, params: &Value) -> Option<Ended> {
        if method == "thread/compacted" || (method == "item/completed" && params.pointer("/item/type").and_then(Value::as_str) == Some("contextCompaction")) {
            self.emit(run, "session.compaction_complete", json!({}), None);
        }
        let delta = text(params, "delta").unwrap_or_default();
        let item_id = text(params, "itemId").unwrap_or_default();
        match method {
            "item/started" => self.began(progress, run, stop, &params["item"]).await,
            "item/agentMessage/delta" => {
                if let Some((_, said)) = progress.text.iter_mut().find(|(id, _)| id == item_id) {
                    said.push_str(delta);
                    self.emit(run, "assistant.message_delta", json!({"deltaContent": delta}), None);
                }
            }
            "item/reasoning/summaryPartAdded" => {
                if params["summaryIndex"].as_u64().is_some_and(|index| index > 0) {
                    self.emit(run, "assistant.reasoning_delta", json!({"reasoningId": item_id, "deltaContent": "\n\n"}), None);
                }
            }
            "item/reasoning/summaryTextDelta" | "item/reasoning/textDelta" => {
                self.emit(run, "assistant.reasoning_delta", json!({"reasoningId": item_id, "deltaContent": delta}), None);
            }
            "item/commandExecution/outputDelta" => self.emit(run, "tool.shell_output", json!({"toolCallId": item_id, "text": delta}), None),
            "item/mcpToolCall/progress" => {
                self.emit(run, "tool.execution_progress", json!({"toolCallId": item_id, "progressMessage": params["message"]}), None);
            }
            "item/completed" => self.finished(progress, run, &params["item"]),
            "turn/plan/updated" => {
                let rows: Vec<Value> = params["plan"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                    .map(|(index, step)| json!({"id": (index + 1).to_string(), "title": step["step"], "status": step["status"]}))
                    .collect();
                self.state.lock().todos = Some(json!({"rows": rows, "dependencies": []}));
                self.emit(run, "session.todos_changed", json!({}), None);
            }
            "thread/tokenUsage/updated" => self.counted(progress, run, &params["tokenUsage"]),
            "error" => {
                if params["willRetry"] != true
                    && let Some(message) = params.pointer("/error/message").and_then(Value::as_str)
                {
                    progress.failure = message.to_owned();
                }
            }
            "turn/completed" => {
                let ours = self.state.lock().running.as_ref().and_then(|running| running.codex.clone());
                let turn = &params["turn"];
                if ours.is_some() && text(turn, "id") != ours.as_deref() {
                    return None;
                }
                progress.duration = turn["durationMs"].as_u64();
                return Some(Ended {
                    status: text(turn, "status").unwrap_or_default().to_owned(),
                    error: turn.pointer("/error/message").and_then(Value::as_str).unwrap_or_default().to_owned(),
                });
            }
            _ => {}
        }
        None
    }

    async fn began(&self, progress: &mut Progress, run: &str, stop: &CancellationToken, item: &Value) {
        let Some(id) = text(item, "id").map(str::to_owned) else { return };
        progress.items.insert(id.clone(), item.clone());
        if item["type"] == "agentMessage" {
            // Several messages in a turn read as paragraphs of one reply.
            if !progress.text.is_empty() {
                self.emit(run, "assistant.message_delta", json!({"deltaContent": "\n\n"}), None);
            }
            progress.text.push((id.clone(), String::new()));
        }
        if item["type"] == "userMessage" {
            // The first is the turn's own. With each one after it the model has a message that was added, and what it
            // said before belongs to the reply before that.
            let own = !std::mem::replace(&mut progress.asked, true);
            let added = !own
                && self.state.lock().running.as_mut().is_some_and(|running| {
                    let waits = running.added > 0;
                    running.added = running.added.saturating_sub(1);
                    waits
                });
            if added {
                self.emit(run, "user.message", json!({"delivery": "steering"}), Some(id));
            }
            return;
        }
        let Some(step) = wire::step(item) else { return };
        let mut start = json!({"toolCallId": id, "toolName": step.name, "arguments": step.arguments});
        if let Some(server) = &step.server {
            start["mcpServerName"] = json!(server);
            start["mcpToolName"] = json!(step.name);
        }
        self.emit(run, "tool.execution_start", start, None);
        if item["type"] == "collabAgentToolCall" {
            let name = text(item, "tool").unwrap_or("Helper");
            self.emit(run, "subagent.started", json!({"toolCallId": id, "agentName": name, "prompt": item["prompt"]}), None);
        }
        if item["type"] == "mcpToolCall"
            && item["server"] == BRIDGE
            && let Some(running) = self.state.lock().running.as_mut()
        {
            running.own.push(Own { id: id.clone(), tool: step.name.clone(), input: step.arguments, claimed: false });
        }
        if wire::acts(item) {
            progress.open.push(id.clone());
            // Codex may act without asking: the start is saved as soon as it is heard of.
            self.desk.on_record(&self.id, run, &id, &step.name, false, stop).await;
        }
    }

    fn finished(&self, progress: &mut Progress, run: &str, item: &Value) {
        let Some(id) = text(item, "id").map(str::to_owned) else { return };
        progress.items.insert(id.clone(), item.clone());
        progress.open.retain(|open| *open != id);
        match item["type"].as_str() {
            Some("agentMessage") => {
                // The finished message is the truth; deltas may have been dropped.
                let whole = item["text"].as_str().unwrap_or_default();
                let at = progress.text.iter().position(|(entry, _)| *entry == id);
                if at.is_none_or(|at| progress.text[at].1.is_empty()) && !whole.is_empty() {
                    self.emit(run, "assistant.message_delta", json!({"deltaContent": whole, "messageId": id}), None);
                }
                match at {
                    Some(at) if !whole.is_empty() => progress.text[at].1 = whole.to_owned(),
                    Some(_) => {}
                    None => progress.text.push((id, whole.to_owned())),
                }
            }
            Some("reasoning") => {
                let summary = joined(&item["summary"]);
                let content = if summary.is_empty() { joined(&item["content"]) } else { summary };
                self.emit(run, "assistant.reasoning", json!({"reasoningId": id, "content": content}), None);
            }
            _ => {
                if wire::step(item).is_none() {
                    return;
                }
                let (success, content, error) = wire::ended(item);
                if item["type"] == "collabAgentToolCall" {
                    self.emit(run, if success { "subagent.completed" } else { "subagent.failed" }, json!({"toolCallId": id}), None);
                }
                let mut done = json!({"toolCallId": id, "success": success});
                if !content.is_empty() {
                    done["result"] = json!({"content": content});
                }
                if !success {
                    let message = [&error, &content].into_iter().find(|words| !words.is_empty()).map_or("Failed", String::as_str);
                    done["error"] = json!({"message": message});
                }
                self.emit(run, "tool.execution_complete", done, None);
            }
        }
    }

    fn counted(&self, progress: &mut Progress, run: &str, usage: &Value) {
        if !usage.is_object() {
            return;
        }
        let (total, last) = (&usage["total"], &usage["last"]);
        // A resumed thread's first report is the baseline its own last call is taken from.
        if progress.baseline.is_none()
            && let (Some(total), Some(last)) = (total.as_object(), last.as_object())
        {
            let before: Map<String, Value> = total
                .iter()
                .map(|(key, value)| (key.clone(), json!(value.as_i64().unwrap_or(0) - last.get(key).and_then(Value::as_i64).unwrap_or(0))))
                .collect();
            progress.baseline = Some(Value::Object(before));
        }
        self.state.lock().total = Some(total.clone());
        if last.is_object() && progress.requests.len() < 1000 {
            let mut request = last.clone();
            request["at"] = json!(bk_base::now_ms());
            progress.requests.push(request);
        }
        if let Some(window) = usage["modelContextWindow"].as_u64() {
            self.emit(run, "session.usage_info", json!({"currentTokens": last["totalTokens"].as_u64().unwrap_or(0), "tokenLimit": window}), None);
            self.shared.note_window(&self.model_name(), window);
        }
    }

    /// Tells what the turn used, in Botkins' terms. Codex's input holds the cached input too.
    fn used(&self, thread: &Thread, run: &str, progress: &Progress) {
        let Some(total) = self.state.lock().total.clone() else { return };
        if progress.requests.is_empty() {
            return;
        }
        let count = |value: &Value, key: &str| value[key].as_i64().unwrap_or(0).max(0) as u64;
        let spent = |key: &str| count(&total, key).saturating_sub(progress.baseline.as_ref().map_or(0, |before| count(before, key)));
        let model = self.model_name();
        let data = |input: u64, output: u64, cached: u64| {
            let mut data = usage_data(input.saturating_sub(cached), output, cached, 0, 0, 0);
            data.insert("model".into(), json!(model));
            if let Some(speed) = &progress.speed {
                data.insert("speed".into(), json!(speed));
            }
            data
        };
        let requests: Vec<Value> = progress
            .requests
            .iter()
            .map(|last| {
                let mut request = data(count(last, "inputTokens"), count(last, "outputTokens"), count(last, "cachedInputTokens"));
                request.insert("at".into(), last["at"].clone());
                Value::Object(request)
            })
            .collect();
        let mut all = data(spent("inputTokens"), spent("outputTokens"), spent("cachedInputTokens"));
        all.insert("metered".into(), json!(self.metered));
        all.insert("requests".into(), Value::Array(requests));
        if let Some(duration) = progress.duration.filter(|duration| *duration > 0) {
            all.insert("duration".into(), json!(duration));
        }
        let _ = thread;
        self.emit(run, "assistant.usage", Value::Object(all), None);
    }

    /// One request of Codex's, answered on its own so that the turn goes on being heard.
    fn asked(&self, progress: &Progress, run: &str, stop: &CancellationToken, method: String, params: Value, answer: oneshot::Sender<Answer>) {
        let Some(me) = self.me.upgrade() else {
            let _ = answer.send(refusal(&method));
            return;
        };
        let item_id = text(&params, "itemId").map(str::to_owned).or_else(|| {
            // Codex asks about an MCP tool without naming its item: the one open for that server is it.
            let server = text(&params, "serverName")?;
            progress.open.iter().rev().find(|id| progress.items.get(*id).is_some_and(|item| item["server"] == server)).cloned()
        });
        let item = item_id.as_ref().and_then(|id| progress.items.get(id)).cloned().unwrap_or(Value::Null);
        let held = progress.held.clone();
        if let Some(id) = &item_id {
            held.lock().insert(id.clone());
        }
        let (run, stop) = (run.to_owned(), stop.clone());
        tokio::spawn(async move {
            let said = tokio::select! {
                biased;
                _ = stop.cancelled() => refusal(&method),
                said = me.answer(&run, &stop, &method, &params, &item, item_id.as_deref()) => said,
            };
            let turned_down = said
                .as_ref()
                .is_ok_and(|said| said["decision"] == "decline" || said["action"] == "decline" || said["permissions"].as_object().is_some_and(Map::is_empty));
            if !turned_down && let Some(id) = &item_id {
                held.lock().remove(id);
            }
            let _ = answer.send(said);
        });
    }

    /// Asks the person. A yes counts only once the workspace has the call's start: one that is gone
    /// lets nothing through.
    async fn allowed(&self, run: &str, stop: &CancellationToken, mut card: Value, call: Option<&str>) -> bool {
        if let Some(call) = call {
            card["toolCallId"] = json!(call);
        }
        let name = card["toolName"].as_str().unwrap_or_default().to_owned();
        let read_only = card["readOnly"] == true;
        self.desk.allows(&self.id, run, &card, stop).await && self.desk.on_record(&self.id, run, call.unwrap_or_default(), &name, read_only, stop).await
    }

    async fn answer(&self, run: &str, stop: &CancellationToken, method: &str, params: &Value, item: &Value, call: Option<&str>) -> Answer {
        let decision = |allowed: bool| Ok(json!({"decision": if allowed { "accept" } else { "decline" }}));
        match method {
            "item/commandExecution/requestApproval" => decision(self.allowed(run, stop, wire::shell_card(params, item), call).await),
            "item/fileChange/requestApproval" => decision(self.allowed(run, stop, wire::write_card(params, item), call).await),
            "item/permissions/requestApproval" => {
                let granted: Map<String, Value> = params["permissions"]
                    .as_object()
                    .into_iter()
                    .flatten()
                    .filter(|(_, value)| !value.is_null())
                    .map(|(key, value)| (key.clone(), value.clone()))
                    .collect();
                let allowed = self.allowed(run, stop, wire::access_card(params), call).await;
                Ok(json!({"permissions": if allowed { granted } else { Map::new() }, "scope": "turn"}))
            }
            "item/tool/requestUserInput" => {
                let mut answers = Map::new();
                for question in params["questions"].as_array().into_iter().flatten() {
                    let options = question["options"].as_array().cloned().unwrap_or_default();
                    let words = [text(question, "header"), text(question, "question")].into_iter().flatten().collect::<Vec<_>>().join(": ");
                    let mut request = json!({
                        "question": words,
                        "choices": options.iter().map(|option| option["label"].clone()).collect::<Vec<_>>(),
                        "allowFreeform": question["isOther"] != false || options.is_empty(),
                    });
                    if options.iter().any(|option| text(option, "description").is_some()) {
                        request["options"] = Value::Array(options);
                    }
                    let reply = self.desk.workspace.question(&self.id, run, &request, stop).await.map_err(|error| (-32000, error.message))?;
                    if let Some(id) = text(question, "id") {
                        answers.insert(id.to_owned(), json!({"answers": [reply["answer"]]}));
                    }
                }
                Ok(json!({"answers": answers}))
            }
            "mcpServer/elicitation/request" => {
                let meta = &params["_meta"];
                if meta["codex_approval_kind"] == "mcp_tool_call" || meta["approval_kind"] == "mcp_tool_call" {
                    // Botkins' own tools never ask: the workspace decides what each of them needs.
                    let allowed = params["serverName"] == BRIDGE || self.allowed(run, stop, wire::mcp_card(params), call).await;
                    return Ok(
                        json!({"action": if allowed { "accept" } else { "decline" }, "content": if allowed { json!({}) } else { Value::Null }, "_meta": null}),
                    );
                }
                let form = json!({
                    "message": params["message"], "requestedSchema": params["requestedSchema"],
                    "mode": if params["mode"] == "url" { "url" } else { "form" }, "url": params["url"],
                });
                let reply = self.desk.workspace.form(&self.id, run, &form, stop).await.unwrap_or(Value::Null);
                let accepted = reply["action"] == "accept";
                let content = if accepted { reply.get("content").cloned().unwrap_or_else(|| json!({})) } else { Value::Null };
                Ok(json!({"action": if accepted { "accept" } else { "cancel" }, "content": content, "_meta": null}))
            }
            other => refusal(other),
        }
    }

    /// The id of Codex's item for a call that came in on the bridge, so its step and result are one.
    async fn claim(&self, tool: &str, input: &Value) -> Option<String> {
        for _ in 0..40 {
            {
                let mut state = self.state.lock();
                let own = &mut state.running.as_mut()?.own;
                if let Some(call) = own.iter_mut().find(|call| !call.claimed && call.tool == tool && call.input == *input) {
                    call.claimed = true;
                    return Some(call.id.clone());
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        None
    }
}

pub(crate) fn hex_of(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// Resets what a turn holds, however the turn is left.
struct Working<'a>(&'a Session, &'a str);

impl Drop for Working<'_> {
    fn drop(&mut self) {
        if let Some(running) = self.0.state.lock().running.take() {
            // Cards that still wait are withdrawn.
            running.stop.cancel();
        }
        self.0.working.store(false, Ordering::SeqCst);
        self.0.desk.workspace.steerable(&self.0.id, self.1, false);
    }
}

#[async_trait]
impl AgentSession for Session {
    fn id(&self) -> &str {
        &self.id
    }

    fn bridge_name(&self) -> &str {
        &self.bridge
    }

    fn opened(&self) -> Opened {
        let state = self.state.lock();
        Opened {
            native_history: false,
            resumed: self.spec.established && self.shared.store.get(&self.id).is_some(),
            harness: "botkins".into(),
            model: json!({"model": state.model.get("model"), "reasoningEffort": state.model.get("reasoningEffort")}),
            added: desk::added(&self.skills),
        }
    }

    fn is_working(&self) -> bool {
        self.working.load(Ordering::SeqCst)
    }

    async fn warm(&self) -> Outcome<()> {
        self.thread().await.map(drop)
    }

    async fn send(&self, params: SendParams, cancel: CancellationToken) -> Outcome<Sent> {
        if self.working.swap(true, Ordering::SeqCst) {
            return Err(Failure::new("This conversation is already working."));
        }
        let stop = cancel.child_token();
        {
            let mut state = self.state.lock();
            state.last_turn.clone_from(&params.turn);
            state.running = Some(Running { turn: params.turn.clone(), stop: stop.clone(), codex: None, own: Vec::new(), added: 0 });
        }
        let _working = Working(self, &params.turn);
        self.turn(&params, &stop).await
    }

    async fn steer(&self, message: Message) -> Outcome<bool> {
        let (thread, turn) = {
            let mut state = self.state.lock();
            let thread = state.thread.clone();
            let running = state.running.as_mut().filter(|running| !running.stop.is_cancelled());
            let turn = running.filter(|_| thread.is_some()).and_then(|running| {
                // Counted before it goes out: the model can have it before the answer is here.
                running.added += usize::from(running.codex.is_some());
                running.codex.clone()
            });
            (thread, turn)
        };
        let (Some(thread), Some(turn)) = (thread, turn) else { return Ok(false) };
        let body = json!({"threadId": thread.id, "expectedTurnId": turn, "input": wire::input(&message.prompt, &message)});
        // One that Codex didn't take waits for the next turn.
        let taken = thread.link.request("turn/steer", body, Duration::from_secs(10)).await.is_ok();
        if !taken && let Some(running) = self.state.lock().running.as_mut().filter(|running| running.codex.as_ref() == Some(&turn)) {
            running.added = running.added.saturating_sub(1);
        }
        Ok(taken)
    }

    fn abort(&self) {
        if let Some(running) = self.state.lock().running.as_ref() {
            running.stop.cancel();
        }
    }

    async fn close(&self, discard: bool) {
        self.abort();
        self.desk.bridge.close(&self.bridge);
        let thread = self.state.lock().thread.clone();
        if let Some(thread) = thread {
            if discard || self.spec.temporary {
                thread.link.unload(&thread.id).await;
            } else {
                self.shared.keep(&thread.id, &thread.signature, &thread.link);
            }
        }
    }

    async fn bridge_call(&self, call: BridgeCall, cancel: CancellationToken) -> ToolAnswer {
        let answered = |text: String, is_error| ToolAnswer { content: vec![json!({"type": "text", "text": text})], is_error };
        let running =
            self.state.lock().running.as_ref().filter(|running| !running.stop.is_cancelled()).map(|running| (running.turn.clone(), running.stop.clone()));
        let Some((turn, stop)) = running else { return answered(IDLE.into(), true) };
        let call_id = self.claim(&call.tool, &call.input).await;
        if call.tool == "skill_read" && !self.skills.tools.is_empty() {
            return match skills::read(&self.skills.list, call.input.get("name").unwrap_or(&Value::Null)) {
                Ok(text) => answered(text, false),
                Err(message) => answered(message, true),
            };
        }
        let done = async {
            if !self.desk.on_record(&self.id, &turn, call_id.as_deref().unwrap_or_default(), &call.tool, false, &cancel).await {
                return Err(Failure::new("Botkins couldn't note that this was about to run, so it didn't."));
            }
            self.desk.workspace.tool(&self.id, Some(&turn), call_id.as_deref().unwrap_or(&call.call_id), &call.tool, &call.input, &cancel, None).await
        };
        tokio::select! {
            biased;
            _ = stop.cancelled() => answered("Stopped by the user.".into(), true),
            done = done => done.unwrap_or_else(|failure| answered(failure.message, true)),
        }
    }

    async fn compact(&self) -> Outcome<()> {
        if self.is_working() {
            return Err(Failure::new("This conversation is already working."));
        }
        let thread = self.thread().await?;
        let mut route = thread.link.route(&thread.id);
        let mut exited = thread.link.rpc.exited();
        thread.link.request("thread/compact/start", json!({"threadId": thread.id}), START).await.map_err(failed)?;
        let done = async {
            loop {
                tokio::select! {
                    biased;
                    heard = route.heard.recv() => match heard {
                        Some(Heard::Told { method, params }) => {
                            if method == "thread/compacted" || params.pointer("/item/type").and_then(Value::as_str) == Some("contextCompaction") && method == "item/completed" {
                                return Ok(());
                            }
                            if method == "turn/completed" {
                                if let Some(message) = params.pointer("/turn/error/message").and_then(Value::as_str) {
                                    return Err(Failure::new(message));
                                }
                                return Ok(());
                            }
                        }
                        Some(Heard::Asked { method, answer, .. }) => { let _ = answer.send(refusal(&method)); }
                        None => return Err(Failure::new("The Codex CLI stopped.")),
                    },
                    _ = async { let _ = exited.wait_for(Option::is_some).await; } => return Err(Failure::new("The Codex CLI stopped.")),
                }
            }
        };
        tokio::time::timeout(Duration::from_secs(300), done).await.map_err(|_| Failure::new("Codex didn't finish compacting in time."))??;
        let turn = self.state.lock().last_turn.clone();
        self.emit(&turn, "session.compaction_complete", json!({}), None);
        Ok(())
    }

    /// The next turn runs on the new model; a Codex thread takes its model with each turn.
    async fn switch_model(&self, model: Map<String, Value>) -> Outcome<()> {
        self.state.lock().model = model;
        Ok(())
    }

    async fn set_mode(&self, mode: &str) -> Outcome<bool> {
        self.state.lock().mode = if mode == "plan" { "plan".into() } else { "interactive".into() };
        Ok(true)
    }

    async fn side_question(&self, question: &str) -> Outcome<String> {
        self.ask_aside(question).await
    }

    async fn inventory(&self, _tools: Option<Value>) -> Outcome<Value> {
        let thread = self.state.lock().thread.clone();
        let mut servers = Vec::new();
        let listed = match &thread {
            // Only a thread that is running knows its servers; a menu never starts one.
            Some(thread) => thread
                .link
                .request("mcpServerStatus/list", json!({"threadId": thread.id, "detail": "toolsAndAuthOnly"}), Duration::from_secs(20))
                .await
                .unwrap_or(Value::Null),
            None => Value::Null,
        };
        for name in self.spec.mcp_servers.keys() {
            let found = listed["data"].as_array().into_iter().flatten().find(|server| server["name"] == name.as_str());
            let status = match found {
                Some(server) if !server["toolsError"].is_null() => "failed",
                Some(server) if server["authStatus"] == "notLoggedIn" => "needs-auth",
                Some(server) if server["runtimeStatus"] == "starting" => "pending",
                Some(_) => "connected",
                None if thread.is_some() => "failed",
                None => "not started",
            };
            let tools = found
                .and_then(|server| server["tools"].as_object())
                .into_iter()
                .flatten()
                .map(|(_, tool)| json!({"name": tool["name"], "description": tool["description"].as_str().unwrap_or_default()}))
                .collect();
            servers.push(ServerView { name: name.clone(), status: status.into(), tools });
        }
        Ok(build_inventory("ChatGPT", &self.spec.tools, &servers, &skills::choices(&self.skills.list), true))
    }

    fn todos(&self) -> Value {
        self.state.lock().todos.clone().unwrap_or(Value::Null)
    }

    fn current_model(&self) -> Value {
        let state = self.state.lock();
        json!({"model": state.model.get("model"), "reasoningEffort": state.model.get("reasoningEffort")})
    }
}
