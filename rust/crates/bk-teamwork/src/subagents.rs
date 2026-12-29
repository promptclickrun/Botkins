//! Host-level subagents: any bot can start focused child runs through Botkins' own pipeline.
//!
//! Follows subagents.mjs. A child works in an isolated, temporary session of its own, with no
//! recursion. Its progress, tool steps and usage go straight into `run.agents` and `run.steps`, so
//! the apps show live child status. The chat owns the worker and wakes the parent for results it
//! hasn't collected ([`crate::children`]).

use std::{path::PathBuf, sync::Arc};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, uuid};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace, people::Sender, rules, work::Lane};
use bk_state::{Bot, Chat, Run, State};
use bk_talk::{Live, activity::record_activity_apart, canvas::record_canvas, keep_moving::sender_key};
use parking_lot::Mutex;
use tokio::sync::watch;

use crate::{
    Hub,
    children::{Parent, Starting, bounded, child_wait_signal, discarded, turn_live},
    models::{
        ROUTER_PATTERNS, check_rules, default_model, model_name, only, override_parameter, resolve_subagent_model, with_effort, work_type_field,
        work_type_parameter,
    },
    port::{ChildReply, ChildTurn, Dispatch, Plan, PreWork, Profile, Resolved, view_of},
    rows::record_child_reasoning,
    text::{clean_line, grouped, json_text, optional_text},
};

/// What a `subagent_run` child is called to a plugin hook.
pub const SUBAGENT_TYPE: &str = "botkins-subagent";
/// Guards against a runaway reply only, not a throttle: a bot can fan work out widely, and launch
/// again next reply.
pub const MAX_SUBAGENTS: usize = 64;
pub const MAX_PARALLEL: usize = 32;
/// Says that setModel takes the scope "subagents": the Default subagents model.
pub const SUBAGENT_MODELS: &str = "subagent-models-v1";
const TASK_MAX: usize = 16000;
const RESULT_MAX: usize = 32000;
const LABEL_MAX: usize = 80;
/// A worker's own chat ("worker-message-v1"): how much of a person's message and of what the
/// worker says between steps is kept, and how many.
const MESSAGE_MAX: usize = 4000;
const INTERIM_MAX: usize = 2000;
const MESSAGES_KEPT: usize = 30;
const NOT_ACTIVE: &str = "This turn is no longer active.";

/// One subagent as the parent turn holds it.
pub struct Sub {
    pub id: String,
    pub label: String,
    pub turn: Arc<Turn>,
    started: i64,
    model: Option<String>,
    state: Mutex<SubState>,
    done: watch::Receiver<bool>,
}

#[derive(Default)]
struct SubState {
    /// "Running", "Done", "Stopped" or "Failed".
    status: &'static str,
    finished: Option<i64>,
    reply: Option<String>,
    error: Option<String>,
    stopped_by_tool: bool,
}

impl Sub {
    pub fn status(&self) -> &'static str {
        self.state.lock().status
    }

    fn running(&self) -> bool {
        self.status() == "Running"
    }

    /// The child's own summary: what the parent is told.
    pub fn summary(&self) -> Value {
        let state = self.state.lock();
        let mut out = Map::new();
        out.insert("id".into(), self.id.as_str().into());
        out.insert("label".into(), self.label.as_str().into());
        out.insert("status".into(), state.status.into());
        if let Some(model) = &self.model {
            out.insert("model".into(), model.as_str().into());
        }
        out.insert("durationMs".into(), (state.finished.unwrap_or_else(now_ms) - self.started).into());
        if let Some(reply) = &state.reply {
            out.insert("reply".into(), reply.as_str().into());
        }
        if let Some(error) = &state.error {
            out.insert("error".into(), error.as_str().into());
        }
        Value::Object(out)
    }

    /// Access may change after the child finishes, while its caller still waits.
    fn summary_for(&self, owner: &Turn) -> Value {
        let held = owner.state();
        if held.more.truthy("discardPrivateOutput") {
            return json!({"id": self.id, "status": self.status()});
        }
        self.summary()
    }

    /// Ends when the child has ended and its result is recorded.
    pub async fn finished(&self) {
        let mut done = self.done.clone();
        let _ = done.wait_for(|done| *done).await;
    }
}

/// What a child is started with.
#[derive(Clone, Default)]
pub struct Spec {
    pub body: String,
    pub label: String,
    pub model_override: Option<Value>,
    pub folder_override: Option<String>,
    pub readonly: bool,
    /// Held to reads by its approval level and the tools it gets, not only told to (a Router reviewer).
    pub enforce_readonly: bool,
    pub router_worker: bool,
    pub parent_agent_id: Option<String>,
    pub expecting: Option<String>,
    pub constraints: Option<String>,
    pub profile: Option<Profile>,
    pub plan: Option<Plan>,
    pub orchestration: Option<Value>,
    /// The delegation rules the job was dispatched under.
    pub policy: Value,
    /// A saved worker continued under its own id: `(id, the words that continue it)`.
    pub resume: Option<(String, String)>,
}

/// What the Router asks of one bounded worker ([`Hub::run_worker`]).
#[derive(Clone, Default)]
pub struct WorkerSpec {
    pub body: String,
    pub label: String,
    pub model_override: Option<Value>,
    pub policy: Value,
    pub orchestration: Option<Value>,
    pub readonly: bool,
    pub router_worker: bool,
    pub parent_agent_id: Option<String>,
    pub folder: Option<String>,
    pub expecting: Option<String>,
    pub constraints: Option<String>,
    /// How long it may work, in milliseconds.
    pub wait_ms: Option<u64>,
    /// `wait_ms` is the limit itself, not a floor above the child-work limit.
    pub exact_wait: bool,
}

/// Accepted steering ends a wait only where a late result still reaches the chat. Scoped Inbox
/// asks and host dispatch collect their children inside the turn.
fn late_delivery(chat: Option<&Chat>, run: Option<&Run>) -> bool {
    chat.is_some_and(|chat| !chat.extra.truthy("hostDispatch")) && !run.is_some_and(|run| run.extra.truthy("inbox"))
}

/// One-shot requests have no later turn. Jobs that publish or settle on the parent's reply need the
/// result inline by default. An explicit async choice still wins.
fn background_by_default(chat: Option<&Chat>, run: Option<&Run>) -> bool {
    let chat_says = chat.is_some_and(|chat| {
        chat.extra.truthy("hostDispatch") || chat.extra.truthy("temporary") || (chat.extra.truthy("thread") && !chat.extra.at("thread").truthy("reportedAt"))
    });
    let run_says = run.is_some_and(|run| {
        run.extra.truthy("inbox")
            || run.task_id.is_some()
            || run.extra.truthy("chatTaskId")
            || run.workflow_run_id.is_some()
            || run.extra.get("scheduleId").is_some_and(|id| !id.is_null())
            || run.extra.truthy("goalRevision")
    });
    !(chat_says || run_says)
}

/// A chat can alternate between a person and a job: its cached instructions and tool schema stay
/// stable. Only the handler resolves an omitted async flag.
fn launch_guidance(chat: Option<&Chat>) -> &'static str {
    if chat.is_some_and(|chat| chat.extra.truthy("hostDispatch") || chat.extra.truthy("temporary")) {
        "This request has no follow-up turn. Workers return results inline by default. Collect results before replying."
    } else {
        "In interactive chats, workers run in the background by default and return IDs immediately. Use async: false for an inline result. Each uncollected result wakes you here. Do independent work without polling, then verify the result before reporting completion. One-shot requests and jobs that finish with your reply default to inline results."
    }
}

fn ids_schema() -> Value {
    json!({"type": "array", "items": {"type": "string"}, "description": "Select these subagent IDs instead of one id."})
}

/// Subagent instructions appended inside a child session. They are the same for every child of a
/// bot, so children started side by side share the start of their requests, which a model caches
/// once for all of them. What differs between children is in the task they are sent.
pub fn child_instructions(parent: &Bot) -> String {
    format!(
        "\n\nYou are an isolated Botkins subagent launched by {} ({}). Complete the assigned task directly and return a concise, factual result for the parent agent. Follow the mode, expected output and constraints given with your task. You cannot ask the user questions directly or spawn further subagents; report any missing facts or blockers clearly in your reply.",
        parent.name,
        parent.role.as_deref().unwrap_or("undefined")
    )
}

/// A child's first message: its name, mode, expected output and constraints, then the task.
pub fn child_task(spec: &Spec) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("Subagent: {}.", if spec.label.is_empty() { "Subagent" } else { &spec.label }));
    // A plugin supplies task context, never system instructions or a new approval mode.
    if let Some(profile) = &spec.profile {
        lines.push(format!("Plugin profile ({}):\n{}\n", profile.name, profile.body));
    }
    if spec.readonly {
        lines.push("Read-only mode: inspect and report only; do not modify files, run mutating commands, or perform external writes.".into());
    }
    if let Some(expecting) = &spec.expecting {
        lines.push(format!("Expected output: {expecting}."));
    }
    if let Some(constraints) = &spec.constraints {
        lines.push(format!("Constraints: {constraints}."));
    }
    format!("{}\n\nTask:\n{}", lines.join("\n"), spec.body)
}

/// Resolves an optional working folder override, ensuring it exists and is a directory.
fn resolve_folder(state: &State, chat: &Chat, cwd: &Value) -> Result<Option<String>> {
    if cwd.is_null() || cwd.as_str() == Some("") {
        return Ok(None);
    }
    let Some(text) = cwd.as_str().map(js::trim).filter(|text| !text.is_empty()) else {
        return Err(Error::new("cwd must be a non-empty folder path."));
    };
    let base: Option<PathBuf> = rules::folder_for(state, chat).or_else(|| chat.extra.filled("folder").map(PathBuf::from));
    let path = PathBuf::from(text);
    let target = if path.is_absolute() {
        path
    } else {
        match base {
            Some(base) => base.join(&path),
            None => std::env::current_dir().map(|cwd| cwd.join(&path)).unwrap_or(path),
        }
    };
    if !target.exists() {
        return Err(Error::new(format!("Subagent folder does not exist: {}", target.display())));
    }
    if !target.is_dir() {
        return Err(Error::new(format!("Subagent cwd is not a folder: {}", target.display())));
    }
    Ok(Some(target.to_string_lossy().into_owned()))
}

/// What the tools need of the turn they were made for.
struct Scene {
    bot: Bot,
    chat: Chat,
    run: Run,
}

impl Hub {
    /// The bot, the chat as this turn has it, and its run. Nothing when any is gone.
    fn scene(&self, ws: &Workspace, turn: &Arc<Turn>) -> Option<Scene> {
        let state = ws.read();
        // In a group chat the bot at work is the one speaking, not the one the chat was asked through.
        let bot = state.bot(&turn.speaking())?.clone();
        let chat = turn.see(&state, Chat::clone);
        let run = turn.run(&state, Run::clone)?;
        Some(Scene { bot, chat, run })
    }

    fn assert_active(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, chat: &str) -> Result<()> {
        let (stopped, ended) = {
            let held = turn.state();
            (held.stopped, held.ended)
        };
        if stopped || ended || ws.is_closing() || !turn_live(ws, &self.children, chat, turn) {
            return Err(Error::new(NOT_ACTIVE));
        }
        Ok(())
    }

    /// Prompt guidance shown to top-level turns when host subagents are available.
    pub fn subagent_brief(&self, state: &State, chat: Option<&Chat>, run: Option<&Run>) -> String {
        // A panel's chat never has the subagent tools; another chat has them on every turn.
        if chat.is_some_and(|chat| chat.extra.truthy("helper") || chat.extra.truthy("subagent") || chat.panel_id.is_some())
            || run.is_some_and(|run| run.panel_id.is_some())
        {
            return String::new();
        }
        let model = state.settings().at("subagentModel");
        let choice = match model_name(model).filter(|_| model.truthy("model")) {
            Some(name) => format!(" It runs on the default subagents model ({name}) unless you pass `model`."),
            None => String::new(),
        };
        let wait = if chat.is_some_and(|chat| chat.extra.truthy("hostDispatch") || chat.extra.truthy("temporary")) {
            "Collect results before replying."
        } else {
            "In interactive chats, workers run in the background by default."
        };
        format!("\n\n## Subagents\nPrefer subagent_run over native workers.{choice} {wait}")
    }

    /// The children a parent run has, in the order they started.
    fn bucket(&self, run: &str) -> Vec<Arc<Sub>> {
        self.subs.lock().get(run).cloned().unwrap_or_default()
    }

    /// Cleans up live handles after a parent turn finishes.
    pub fn release_run(&self, run: &str) {
        if !run.is_empty() {
            self.subs.lock().remove(run);
        }
    }

    pub fn subagent_tools(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(scene) = self.scene(ws, turn) else { return Vec::new() };
        if scene.chat.extra.truthy("helper") || scene.chat.extra.truthy("subagent") || scene.run.panel_id.is_some() {
            return Vec::new();
        }
        let profiles = self.ports.hooks.profiles(turn);
        let mut profile_field = Map::new();
        if !profiles.is_empty() {
            let names: Vec<&str> = profiles.iter().map(|profile| profile.name.as_str()).collect();
            let said = profiles.iter().map(|profile| format!("{}: {}", profile.name, profile.description)).collect::<Vec<_>>().join("; ");
            profile_field.insert(
                "profile".into(),
                json!({"type": "string", "enum": names, "description": format!("Optional plugin profile. A task's profile overrides the batch default. {}", js::head(&said, 4000))}),
            );
        }
        let with = |base: Value| {
            let mut base = base;
            if let Some(map) = base.as_object_mut() {
                for (key, value) in &profile_field {
                    map.insert(key.clone(), value.clone());
                }
            }
            base
        };
        let hostd = scene.chat.extra.truthy("hostDispatch");
        let efforts = ROUTER_PATTERNS;
        let item = with(json!({
            "task": {"type": "string", "description": "Task prompt for this subagent."},
            "work_type": work_type_parameter(),
            "confirm_override": override_parameter(),
            "label": {"type": "string", "description": "Short label shown in Activity."},
            "model": {"type": "string", "description": "Optional model override for this subagent."},
            "cwd": {"type": "string", "description": "Optional working directory for this subagent."},
            "readonly": {"type": "boolean", "description": "Read-only mode for this subagent."},
            "reasoning_effort": {"type": "string", "description": "Optional reasoning effort for this subagent's model."},
            "pattern": {"type": "string", "enum": efforts, "description": "Only in a Botkins Router chat: single, cascade or critique for this subagent."},
            "expecting": {"type": "string", "description": "Expected output shape."},
            "constraints": {"type": "string", "description": "Constraints for this subagent."},
        }));
        let top = with(json!({
            "task": {"type": "string", "description": "Task prompt for a single subagent."},
            "work_type": work_type_parameter(),
            "confirm_override": override_parameter(),
            "label": {"type": "string", "description": "Short label shown in Activity (2-5 words)."},
            "model": {"type": "string", "description": "Optional model for this worker, from any provider switched on here (e.g. 'gemini-4-neon' or 'openrouter/qwen/qwen3-coder'). Defaults to the default subagents model when one is set, else the current chat model. Pick a cheaper model for simple work."},
            "cwd": {"type": "string", "description": "Optional working directory for the subagent."},
            "readonly": {"type": "boolean", "description": "When true, instructs the subagent to only inspect/read and make no modifications."},
            "reasoning_effort": {"type": "string", "description": "Optional reasoning effort for this worker's model (e.g. low, medium, high), when the model offers it."},
            "pattern": {"type": "string", "enum": efforts, "description": "Only in a Botkins Router chat: single, cascade (a cheaper read-only draft first, then this worker) or critique (a read-only draft and two reviews first). Left out, the router picks."},
            "expecting": {"type": "string", "description": "Expected output shape (e.g. 'one-line summary', 'JSON list')."},
            "constraints": {"type": "string", "description": "Constraints the subagent must respect."},
            "async": {"type": "boolean", "description": "True returns worker IDs immediately. False waits for inline results for up to four minutes. Omit to use the chat or job default."},
            "tasks": {
                "type": "array",
                "description": format!("Run multiple independent subagents in parallel (max {MAX_PARALLEL})."),
                "items": {"type": "object", "properties": item, "required": ["task"], "additionalProperties": false},
            },
        }));
        let hub = self.clone();
        let run_tool = Tool::new(
            "subagent_run",
            format!(
                "Run one or more isolated Botkins subagents using Botkins' configured providers and models. Pass `task` for a single child, or `tasks` (up to {MAX_PARALLEL}) to run independent children in parallel. {}",
                launch_guidance(Some(&scene.chat))
            ),
            json!({"type": "object", "properties": top, "additionalProperties": false}),
            move |used: Use| {
                let hub = hub.clone();
                async move { hub.run_tool(&used.ws, &used.turn, &used.call_id, used.args.clone()).await.map(Answer::Text) }
            },
        )
        .family("subagents");
        let hub = self.clone();
        let status_tool = Tool::new(
            "subagent_status",
            format!("Check subagents started in this turn.{}", if hostd { "" } else { " A result you do not collect returns to this chat later." }),
            json!({"type": "object", "properties": {
                "id": {"type": "string", "description": "Optional subagent ID to inspect; omit to list all subagents in this turn."},
                "ids": ids_schema(),
            }, "additionalProperties": false}),
            move |used: Use| {
                let hub = hub.clone();
                async move { hub.status_tool(&used.ws, &used.turn, &used.call_id, &used.args) }
            },
        )
        .family("subagents");
        let hub = self.clone();
        let wait_tool = Tool::new(
            "subagent_wait",
            format!(
                "Wait for subagents started in this turn. {}",
                if hostd {
                    "If the wait expires, wait again before replying."
                } else {
                    "If the wait expires, they keep working and the results return to this chat."
                }
            ),
            json!({"type": "object", "properties": {
                "id": {"type": "string", "description": "Optional subagent ID to wait for; omit to wait for all active subagents in this turn."},
                "ids": ids_schema(),
                "timeoutSeconds": {"type": "number", "description": "Wait limit in seconds instead of timeoutMs."},
                "timeoutMs": {"type": "number", "description": "Wait limit in milliseconds (default and max 240000, four minutes)."},
            }, "additionalProperties": false}),
            move |used: Use| {
                let hub = hub.clone();
                async move { hub.wait_tool(&used.ws, &used.turn, &used.call_id, &used.args).await }
            },
        )
        .family("subagents");
        let hub = self.clone();
        let stop_tool = Tool::new(
            "subagent_stop",
            "Abort a running Botkins subagent in this turn.",
            json!({"type": "object", "properties": {"id": {"type": "string", "description": "Subagent ID to stop."}}, "required": ["id"], "additionalProperties": false}),
            move |used: Use| {
                let hub = hub.clone();
                async move { hub.stop_tool(&used.ws, &used.turn, &used.call_id, &used.args).await }
            },
        )
        .family("subagents");
        vec![run_tool, status_tool, wait_tool, stop_tool]
    }

    /// A bot with both kinds of helper can mix up their ids. The error then says where the id belongs,
    /// so that the next call is the right one.
    fn unknown(&self, ws: &Workspace, turn: &Arc<Turn>, name: &str) -> Error {
        self.teammate_job(ws, turn, name).unwrap_or_else(|| Error::new(format!("Unknown subagent \"{name}\".")))
    }

    fn select(&self, ws: &Workspace, turn: &Arc<Turn>, id: Option<&Value>, ids: Option<&Value>) -> Result<Vec<Arc<Sub>>> {
        let bucket = self.bucket(&turn.run_id);
        let ids = match ids {
            Some(Value::String(one)) => Some(vec![Value::String(one.clone())]),
            Some(Value::Array(many)) => Some(many.clone()),
            Some(Value::Null) | None => None,
            Some(_) => return Err(Error::new("Provide one id or an array of ids.")),
        };
        let id = id.filter(|id| !id.is_null());
        if ids.is_none() && id.is_none() {
            return Ok(bucket);
        }
        if ids.is_some() && id.is_some() {
            return Err(Error::new("Provide one id or an array of ids."));
        }
        let wanted = ids.unwrap_or_else(|| id.cloned().into_iter().collect());
        wanted
            .iter()
            .map(|key| {
                let name = js::string(key);
                bucket.iter().find(|sub| sub.id == name).cloned().ok_or_else(|| self.unknown(ws, turn, &name))
            })
            .collect()
    }

    /// What a parent is told of a child: its summary, and that it is still running.
    pub fn report(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, run: &str, sub: &Sub) -> Value {
        let hostd = {
            let state = ws.read();
            turn.see(&state, |chat| chat.extra.truthy("hostDispatch"))
        };
        if let Some(live) = ws.active.get(&turn.chat_id) {
            // Status can return the final result while the child session is still closing.
            let current = live.run_id == run && !live.state().ended;
            if !sub.running() && current {
                self.received(ws, call, &turn.chat_id, &sub.id, true);
            }
        }
        let mut out = sub.summary_for(turn);
        if sub.running() {
            let message =
                if hostd { "Still running. Use subagent_wait before replying." } else { "Still running. You'll get the result in this chat when it finishes." };
            out.put("message", message);
        }
        out
    }

    fn status_tool(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, args: &Value) -> Result<Answer> {
        only("subagent_status", args, &["id", "ids"])?;
        let targets = self.select(ws, turn, args.get("id"), args.get("ids"))?;
        let results: Vec<Value> = targets.iter().map(|sub| self.report(ws, turn, call, &turn.run_id, sub)).collect();
        Ok(Answer::Text(if args.truthy("id") { json_text(&results[0]) } else { json_text(&json!({"subagents": results})) }))
    }

    async fn wait_tool(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, args: &Value) -> Result<Answer> {
        only("subagent_wait", args, &["id", "ids", "timeoutMs", "timeoutSeconds"])?;
        if !args.at("timeoutMs").is_null() && !args.at("timeoutSeconds").is_null() {
            return Err(Error::new("Give timeoutMs or timeoutSeconds, not both."));
        }
        let targets = self.select(ws, turn, args.get("id"), args.get("ids"))?;
        // The wait is always bounded below any transport limit. A child that outlasts it keeps working.
        let cap = self.children.wait();
        let asked = if !args.at("timeoutMs").is_null() {
            js::to_number(args.at("timeoutMs"))
        } else if !args.at("timeoutSeconds").is_null() {
            js::to_number(args.at("timeoutSeconds")) * 1000.0
        } else {
            cap.as_millis() as f64
        };
        let pending: Vec<Arc<Sub>> = targets.iter().filter(|sub| sub.running()).cloned().collect();
        if !pending.is_empty() {
            let ms = if asked.is_finite() { asked.clamp(0.0, cap.as_millis() as f64) } else { cap.as_millis() as f64 };
            let signal = {
                let state = ws.read();
                let (chat, run) = (state.chat(&turn.chat_id), turn.run(&state, Run::clone));
                late_delivery(chat, run.as_ref())
            }
            .then(|| child_wait_signal(turn));
            let all = async {
                for sub in &pending {
                    sub.finished().await;
                }
            };
            let _ = bounded(all, std::time::Duration::from_millis(ms as u64), signal.as_ref()).await;
        }
        let summaries: Vec<Value> = targets.iter().map(|sub| self.report(ws, turn, call, &turn.run_id, sub)).collect();
        Ok(Answer::Text(if args.truthy("id") {
            json_text(&summaries[0])
        } else {
            json_text(&json!({"subagents": summaries, "timedOut": targets.iter().any(|sub| sub.running())}))
        }))
    }

    async fn stop_tool(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, args: &Value) -> Result<Answer> {
        let id = js::string(args.at("id"));
        let sub = self.bucket(&turn.run_id).into_iter().find(|sub| sub.id == id).ok_or_else(|| self.unknown(ws, turn, &id))?;
        if !sub.running() {
            return Ok(Answer::Text(json_text(&sub.summary_for(turn))));
        }
        self.abort_sub(&sub);
        sub.finished().await;
        Ok(Answer::Text(json_text(&self.report(ws, turn, call, &turn.run_id, &sub))))
    }

    /// Stops one child on the parent's behalf: its session ends, and it reads as stopped.
    fn abort_sub(&self, sub: &Sub) {
        sub.state.lock().stopped_by_tool = true;
        sub.turn.cancel.cancel();
    }

    // ── starting children ───────────────────────────────────────────────────────────────────────

    async fn run_tool(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, call: &str, args: Value) -> Result<String> {
        let Some(scene) = self.scene(ws, turn) else { return Err(Error::new(NOT_ACTIVE)) };
        self.assert_active(ws, turn, &turn.chat_id)?;
        let is_batch = !args.list("tasks").is_empty();
        let specs: Vec<Value> = if is_batch {
            args.list("tasks").to_vec()
        } else if args.text("task").is_some_and(|task| !js::trim(task).is_empty()) {
            vec![args.clone()]
        } else {
            return Err(Error::new("Provide `task` (for one subagent) or a non-empty `tasks` array (for parallel subagents)."));
        };
        if specs.len() > MAX_PARALLEL {
            return Err(Error::new(format!("You can launch at most {MAX_PARALLEL} parallel subagents in one call.")));
        }
        let already = self.bucket(&turn.run_id).len();
        if already + specs.len() > MAX_SUBAGENTS {
            return Err(Error::new(format!("You can launch at most {MAX_SUBAGENTS} subagents in one reply (already launched {already}).")));
        }
        // Check even a default overridden by every item. A typo must not launch a partial batch or
        // silently fall back to an unrestricted worker.
        let available = self.ports.hooks.profiles(turn);
        let resolve_profile = |name: &Value, label: &str| -> Result<Profile> {
            let profile = name.as_str().and_then(|name| available.iter().find(|profile| profile.name.to_lowercase() == name.to_lowercase()));
            let Some(profile) = profile else { return Err(Error::new(format!("{label}: that plugin profile isn't available in this turn."))) };
            if js::len(&profile.body) > TASK_MAX {
                return Err(Error::new(format!("{label}: the plugin profile is too long.")));
            }
            Ok(profile.clone())
        };
        let default_profile = match args.get("profile") {
            Some(name) => Some(resolve_profile(name, if is_batch { "Batch" } else { "Subagent #1" })?),
            None => None,
        };
        let mut profiles: Vec<Option<Profile>> = Vec::new();
        for (at, item) in specs.iter().enumerate() {
            profiles.push(match item.get("profile") {
                Some(name) if is_batch => Some(resolve_profile(name, &format!("Subagent #{}", at + 1))?),
                _ => default_profile.clone(),
            });
        }
        // Authorizing verifies the installed snapshots. Do it once for the whole batch on each side
        // of async model selection, not once for every task.
        let check_profiles = || -> Result<()> {
            if profiles.iter().any(Option::is_some) {
                let plugins = {
                    let state = ws.read();
                    ws.people(&state).access(&scene.chat, &turn.sender).plugins
                };
                if !self.ports.hooks.authorized(turn) || !plugins {
                    return Err(Error::new("The selected plugin profiles are no longer available."));
                }
            }
            Ok(())
        };
        check_profiles()?;
        let background = args.at("async") == &Value::Bool(true) || (args.at("async").is_null() && background_by_default(Some(&scene.chat), Some(&scene.run)));
        let signal = (!background && late_delivery(Some(&scene.chat), Some(&scene.run))).then(|| child_wait_signal(turn));
        // Validate all specs up front before spawning anything.
        let mut prepared: Vec<Spec> = Vec::new();
        let policy = ws.read().settings().at("orchestrationRules").clone();
        for (at, item) in specs.iter().enumerate() {
            let body = item.text("task").map(js::trim).unwrap_or_default().to_owned();
            if body.is_empty() {
                return Err(Error::new(format!("Subagent #{} is missing a non-empty task.", at + 1)));
            }
            if js::len(&body) > TASK_MAX {
                return Err(Error::new(format!("Keep each subagent task under {} characters.", grouped(TASK_MAX))));
            }
            let profile = profiles[at].clone();
            let flat = clean_line(item.at("label"), LABEL_MAX);
            let label = if !flat.is_empty() {
                flat
            } else if let Some(profile) = &profile {
                js::head(&profile.name, LABEL_MAX).to_owned()
            } else if is_batch {
                format!("Subagent {}", at + 1)
            } else {
                "Subagent".to_owned()
            };
            let pattern = item.get("pattern").filter(|pattern| !pattern.is_null());
            if let Some(pattern) = pattern
                && !pattern.as_str().is_some_and(|pattern| ROUTER_PATTERNS.contains(&pattern))
            {
                return Err(Error::new(format!("Subagent #{}: pattern is single, cascade or critique.", at + 1)));
            }
            // A router draft would run in a separate session without this profile.
            if profile.is_some() && pattern.is_some_and(|pattern| pattern.as_str() != Some("single")) {
                return Err(Error::new(format!("Subagent #{}: use a single worker for a plugin profile.", at + 1)));
            }
            let pattern = if profile.is_some() { Some("single".to_owned()) } else { pattern.and_then(Value::as_str).map(str::to_owned) };
            let effort = optional_text(item.at("reasoning_effort"), 20);
            let work_type = work_type_field(item.get("work_type").or_else(|| args.get("work_type")))?;
            let governed = self.ports.rules.governs(&ws.read(), "subagent", &scene.bot.id, work_type.as_deref());
            let exception = item.at("confirm_override") == &Value::Bool(true);
            let named_effort = if governed && !exception { None } else { effort.as_deref() };
            let named = resolve_subagent_model(ws, &*self.ports.router, item.get("model"), named_effort).await?;
            let owner_default = if named.is_some() { None } else { default_model(ws, &*self.ports.router).await };
            let mut model_override = named.clone().or(owner_default);
            // The Botkins Router: the job's policy picks this child's model, effort and pattern.
            let mut explicit = Map::new();
            if let Some(named) = &named {
                explicit.insert("selection".into(), named.clone());
            }
            if let Some(effort) = &effort {
                explicit.insert("effort".into(), effort.as_str().into());
            }
            if let Some(pattern) = &pattern {
                explicit.insert("pattern".into(), pattern.as_str().into());
            }
            let plan = self
                .ports
                .router
                .plan(ws, turn, Dispatch { kind: "subagent", body: body.clone(), explicit: Value::Object(explicit), keep_specialist_model: None })
                .await?;
            if let (Some(plan), None) = (&plan, &named)
                && plan.selection.is_some()
            {
                model_override = plan.selection.clone();
            }
            let effective = || {
                let state = ws.read();
                ws.engine().effective_model(ws, &state, &scene.chat)
            };
            // An effort with no model named: the routed, default or parent model must offer it, else
            // say so (never claim it ran).
            if let (Some(effort), None, false) = (&effort, &named, governed) {
                let base = model_override.clone().unwrap_or_else(effective);
                model_override = Some(with_effort(ws, &*self.ports.router, &base, effort).await?);
            }
            let mut orchestration = None;
            if governed || exception {
                let human = if exception {
                    let Some(chosen) = named.as_ref().filter(|named| named.truthy("model")) else { return Err(Error::new("Name a model for this exception.")) };
                    self.ports.rules.confirm(ws, turn, Some(chosen), &format!("Subagent: {label}\n{body}")).await?;
                    true
                } else {
                    false
                };
                let context = json!({
                    "role": "subagent", "botId": scene.bot.id, "workType": work_type,
                    "plan": plan.as_ref().map(|plan| json!({"selection": plan.selection, "pattern": plan.pattern})),
                    "selection": model_override.clone().unwrap_or_else(effective),
                    "requestedEffort": effort, "human": human,
                    "source": if named.is_some() { "agent" } else if plan.is_some() { "router" } else { "default" },
                });
                let Resolved { selection, trace } = self.ports.rules.resolve(ws, context).await?;
                model_override = selection;
                orchestration = trace;
            }
            let mut plan = plan;
            if let Some(plan) = plan.as_mut() {
                plan.trace.insert("workType".into(), work_type.as_deref().map_or(Value::Null, Value::from));
            }
            if profile.is_some() && model_override.is_none() {
                model_override = Some(effective());
            }
            if plan.is_none() && pattern.as_deref().is_some_and(|pattern| pattern != "single") {
                return Err(Error::new(format!("Subagent #{}: pattern needs a Botkins Router chat. Leave it out here.", at + 1)));
            }
            let folder_override = resolve_folder(&ws.read(), &scene.chat, item.at("cwd"))?;
            prepared.push(Spec {
                policy: policy.clone(),
                plan,
                orchestration,
                body,
                profile,
                label,
                model_override,
                folder_override,
                readonly: item.at("readonly") == &Value::Bool(true),
                expecting: optional_text(item.at("expecting"), 2000),
                constraints: optional_text(item.at("constraints"), 2000),
                ..Spec::default()
            });
        }
        self.assert_active(ws, turn, &turn.chat_id)?;
        check_profiles()?;
        // Check the selected routes together, before launching even the first worker.
        for (at, spec) in prepared.iter().enumerate() {
            if spec.profile.is_some() && !self.ports.hooks.runs_profiles(spec.model_override.as_ref()) {
                return Err(Error::new(format!("Subagent #{}: choose a model that runs on the Botkins harness for this plugin profile.", at + 1)));
            }
        }
        let handles: Vec<Arc<Sub>> = prepared.into_iter().map(|spec| self.spawn(ws, &scene, Parent::of(turn), Some(turn.clone()), spec)).collect();
        if background {
            let launched: Vec<Value> = handles
                .iter()
                .map(|sub| {
                    let mut out = Map::new();
                    out.insert("id".into(), sub.id.as_str().into());
                    out.insert("label".into(), sub.label.as_str().into());
                    out.insert("status".into(), sub.status().into());
                    if let Some(model) = &sub.model {
                        out.insert("model".into(), model.as_str().into());
                    }
                    Value::Object(out)
                })
                .collect();
            return Ok(json_text(&if is_batch {
                json!({"async": true, "subagents": launched})
            } else {
                let mut one = launched[0].as_object().cloned().unwrap_or_default();
                let mut out = Map::new();
                out.insert("async".into(), true.into());
                out.append(&mut one);
                Value::Object(out)
            }));
        }
        let all = async {
            for sub in &handles {
                sub.finished().await;
            }
        };
        let _ = bounded(all, self.children.wait(), signal.as_ref()).await;
        let results: Vec<Value> = handles.iter().map(|sub| self.report(ws, turn, call, &turn.run_id, sub)).collect();
        Ok(json_text(&if is_batch { json!({"results": results}) } else { results[0].clone() }))
    }

    /// One bounded worker of the Botkins Router: a child on `spec.model_override` with `spec.body`
    /// as its whole context, shown in Activity like any subagent, waited for within the child-work
    /// limit (or `spec.wait_ms` when given). Gives its summary; never fails for a failed child.
    pub async fn run_worker(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, spec: WorkerSpec) -> Result<Value> {
        let Some(scene) = self.scene(ws, turn) else { return Err(Error::new(NOT_ACTIVE)) };
        self.assert_active(ws, turn, &turn.chat_id)?;
        let wait_ms = spec.wait_ms.filter(|ms| *ms > 0);
        let label = clean_line(&Value::String(spec.label.clone()), LABEL_MAX);
        let sub = self.spawn(
            ws,
            &scene,
            Parent::of(turn),
            Some(turn.clone()),
            Spec {
                body: js::head(&spec.body, TASK_MAX).to_owned(),
                label: if label.is_empty() { "Router worker".into() } else { label },
                model_override: spec.model_override,
                policy: spec.policy,
                orchestration: spec.orchestration,
                readonly: spec.readonly,
                enforce_readonly: spec.readonly,
                router_worker: spec.router_worker,
                parent_agent_id: spec.parent_agent_id,
                folder_override: spec.folder,
                expecting: optional_text(&Value::String(spec.expecting.unwrap_or_default()), 2000),
                constraints: optional_text(&Value::String(spec.constraints.unwrap_or_default()), 2000),
                ..Spec::default()
            },
        );
        // The parent's Stop (and a forced end) stops this worker with it: it is part of the parent's turn.
        let link = {
            let (parent, child) = (turn.cancel.clone(), sub.turn.clone());
            tokio::spawn(async move {
                parent.cancelled().await;
                child.cancel.cancel();
            })
        };
        // A router leg's policy budget (exact) is its limit; any other worker waits at least the
        // child-work limit.
        let limit = match (spec.exact_wait, wait_ms) {
            (true, Some(ms)) => std::time::Duration::from_millis(ms),
            (_, Some(ms)) => self.children.wait().max(std::time::Duration::from_millis(ms)),
            _ => self.children.wait(),
        };
        let _ = bounded(sub.finished(), limit, None).await;
        link.abort();
        let summary = sub.summary_for(turn);
        // The router uses the result itself in this turn: it is never delivered to the chat again.
        if !sub.running() {
            self.acknowledge(ws, &turn.chat_id, &sub.id, true);
        } else {
            // Past the limit: stopped, so its late result never starts a turn of its own.
            self.stop_child(ws, &turn.chat_id, &sub.id);
            self.abort_sub(&sub);
            sub.finished().await;
        }
        Ok(summary)
    }

    // ── a person writes to a worker ─────────────────────────────────────────────────────────────

    /// A person's message to a subagent ("worker-message-v1"). While it works the message steers
    /// it, when its harness can take one mid-turn and the person is the one it works for;
    /// otherwise it waits and continues the worker once this turn ends. A finished worker is
    /// continued at once: a new session reads its saved conversation, and its new answer goes back
    /// to the parent chat.
    pub fn message(self: &Arc<Self>, ws: &Arc<Workspace>, chat_id: &str, id: &str, text: &str, author: Option<Map>) -> Result<Value> {
        if js::trim(text).is_empty() {
            return Err(Error::new("Write a message first."));
        }
        if js::len(text) > TASK_MAX {
            return Err(Error::new(format!("Keep a message under {} characters.", grouped(TASK_MAX))));
        }
        let item = {
            let mut state = ws.write();
            let chat = rules::chat(&state, chat_id)?;
            let main = chat.is_main();
            let fork = chat.extra.get("activeFork").cloned();
            let chat = chat.clone();
            let run = state.runs().iter().find(|run| {
                run.chat_id == chat.id
                    && (!main || run.extra.get("forkId").cloned().unwrap_or(Value::Null) == fork.clone().unwrap_or(Value::Null))
                    && run.extra.list("agents").iter().any(|agent| agent.text("id") == Some(id))
            });
            let Some(run_id) = run.map(|run| run.id.clone()) else { return Err(Error::new("That subagent is no longer listed.")) };
            let agent =
                state.run(&run_id).and_then(|run| run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(id)).cloned()).unwrap_or(Value::Null);
            let spec_bot = agent.at("spec").text("botId").map(str::to_owned);
            if !agent.truthy("spec") || spec_bot.as_deref().is_none_or(|bot| state.bot(bot).is_none()) {
                return Err(Error::new("This worker can't take messages."));
            }
            let bots = rules::bots_of(&state, &chat)?;
            rules::assert_access(&state, &chat, bots)?;
            let mut item = Map::new();
            item.insert("id".into(), uuid().into());
            item.insert("text".into(), text.into());
            item.insert("time".into(), now_ms().into());
            if let Some(author) = author {
                item.insert("author".into(), Value::Object(author));
            }
            let item = Value::Object(item);
            if let Some(held) = state.run_mut(&run_id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(id))) {
                held.list_mut("queued").push(item.clone());
            }
            (item, run_id)
        };
        let (item, run_id) = item;
        let live = self.working(id);
        let delivery = match &live {
            None => "follow-up",
            Some(turn) if turn.state().steer.is_some() && sender_key(&item) == sender_key(&self.sender_value(turn)) => "steer",
            Some(_) => "queue",
        };
        self.flush(ws, &run_id, id);
        Ok(json!({"delivery": delivery}))
    }

    /// The sender of a turn, as the shape a queued message is compared with.
    fn sender_value(&self, turn: &Turn) -> Value {
        let mut out = Map::new();
        if let Some(author) = &turn.sender.author {
            out.insert("author".into(), Value::Object(author.clone()));
        }
        Value::Object(out)
    }

    /// The live child turn of a worker that is still on a turn.
    fn working(&self, id: &str) -> Option<Arc<Turn>> {
        self.children.get(id).map(|live| live.turn).filter(|turn| !turn.state().ended)
    }

    /// Delivers what people wrote to a worker: into its turn when that can take it, else as its next turn.
    fn flush(self: &Arc<Self>, ws: &Arc<Workspace>, run_id: &str, id: &str) {
        let Some(turn) = self.working(id) else {
            self.resume(ws, run_id, id);
            return;
        };
        // A live session carries its turn's tools and permissions: only the person it works for steers it.
        let mine = self.sender_value(&turn);
        let (steer, steering) = {
            let held = turn.state();
            (held.steer.clone(), held.more.contains_key("steering"))
        };
        let Some(steer) = steer else { return };
        if steering || next_queued(&ws.read(), run_id, id, &mine).is_none() {
            return;
        }
        turn.state().more.insert("steering".into(), true.into());
        let (hub, ws, run_id, id, turn) = (self.clone(), ws.clone(), run_id.to_owned(), id.to_owned(), turn);
        tokio::spawn(async move {
            loop {
                let item = next_queued(&ws.read(), &run_id, &id, &mine);
                let Some(item) = item else { break };
                if turn.state().steer.is_none() || turn.state().stopped || turn.state().ended {
                    break;
                }
                let name = item.at("author").text("name").unwrap_or("The person").to_owned();
                let prompt = format!(
                    "[{name} wrote this to you directly while you work. Where it differs from your task, follow it.]\n{}",
                    item.text("text").unwrap_or_default()
                );
                let instructions = turn.instructions();
                let _updating = instructions.order.lock().await;
                if !steer(json!({"prompt": prompt, "attachments": []})).await.unwrap_or(false) {
                    break;
                }
                instructions.advance();
                hub.take(&ws, &run_id, &id, &[item.text("id").unwrap_or_default().to_owned()], true);
            }
            turn.state().more.remove("steering");
        });
    }

    /// Moves delivered messages into the worker's conversation, after the answer it had given before them.
    fn take(&self, ws: &Workspace, run_id: &str, id: &str, items: &[String], steered: bool) {
        let mut state = ws.write();
        let Some(agent) = state.run_mut(run_id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(id))) else {
            return;
        };
        let queued: Vec<Value> = agent.list("queued").to_vec();
        let taken: Vec<&Value> = queued.iter().filter(|item| item.text("id").is_some_and(|key| items.iter().any(|one| one == key))).collect();
        if !steered && agent.truthy("result") {
            let said = json!({"role": "assistant", "text": agent.at("result"), "time": agent.at("finished").as_i64().unwrap_or_else(now_ms)});
            agent.list_mut("messages").push(said);
            agent.drop_field("result");
        }
        for item in &taken {
            let mut message = Map::new();
            message.insert("role".into(), "user".into());
            message.insert("text".into(), js::head(item.text("text").unwrap_or_default(), MESSAGE_MAX).into());
            message.insert("time".into(), now_ms().into());
            if steered {
                message.insert("steered".into(), true.into());
            }
            if item.truthy("author") {
                message.insert("author".into(), item.at("author").clone());
            }
            agent.list_mut("messages").push(Value::Object(message));
        }
        let messages = agent.list_mut("messages");
        if messages.len() > MESSAGES_KEPT {
            let drop = messages.len() - MESSAGES_KEPT;
            messages.drain(0..drop);
        }
        let left: Vec<Value> = queued.into_iter().filter(|item| !item.text("id").is_some_and(|key| items.iter().any(|one| one == key))).collect();
        if left.is_empty() {
            agent.drop_field("queued");
        } else {
            agent.put("queued", left);
        }
        agent.drop_field("held");
    }

    /// Continues a worker that is not on a turn with the messages waiting for it, one sender's at a time.
    fn resume(self: &Arc<Self>, ws: &Arc<Workspace>, run_id: &str, id: &str) {
        let found = {
            let state = ws.read();
            let Some(run) = state.run(run_id) else { return };
            let Some(agent) = run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(id)).cloned() else { return };
            let Some(first) = agent.list("queued").first().cloned() else { return };
            let Some(bot) = agent.at("spec").text("botId").and_then(|bot| state.bot(bot)).cloned() else { return };
            let Some(chat) = state.chat(&run.chat_id).cloned() else { return };
            (agent, first, bot, chat, run.clone())
        };
        let (agent, first, bot, chat, run) = found;
        if ws.is_closing() {
            return;
        }
        let key = sender_key(&first);
        let batch: Vec<Value> = agent.list("queued").iter().filter(|item| sender_key(item) == key).cloned().collect();
        let batch_ids: Vec<String> = batch.iter().filter_map(|item| item.text("id").map(str::to_owned)).collect();
        // The messages before this batch are what the worker said and was told since its task.
        let lines: Vec<String> = {
            let messages = agent.list("messages");
            let mut all: Vec<Value> = messages.to_vec();
            if agent.truthy("result") {
                all.push(json!({"role": "assistant", "text": agent.at("result")}));
            }
            all.iter()
                .map(|m| {
                    format!(
                        "{}: {}",
                        if m.text("role") == Some("assistant") { "You".to_owned() } else { m.at("author").text("name").unwrap_or("The person").to_owned() },
                        m.text("text").unwrap_or_default()
                    )
                })
                .collect()
        };
        self.take(ws, run_id, id, &batch_ids, false);
        // An answer the parent has not read yet goes to it with the new one, as one result under the
        // worker's id (the oldest unread one: the answer to the parent's own task).
        let earlier = {
            let state = ws.read();
            state
                .chat(&chat.id)
                .and_then(|chat| chat.extra.list("childWork").iter().find(|row| row.text("id") == Some(id) && !row.at("result").is_null()).cloned())
                .and_then(|row| {
                    let held = if row.truthy("earlier") { row.at("earlier").clone() } else { row.at("result").clone() };
                    held.as_str().map(str::to_owned)
                })
        };
        self.acknowledge(ws, &chat.id, id, true);
        let joined = lines.join("\n\n");
        let history = if joined.is_empty() {
            String::new()
        } else {
            let shown = if js::len(&joined) > 30000 { format!("\u{2026}{}", js::tail(&joined, 30000)) } else { joined };
            format!("Conversation since the task:\n{shown}\n\n")
        };
        let name = first.at("author").text("name").unwrap_or("The person").to_owned();
        let prompt = format!(
            "You worked on the task above earlier. {name} now writes to you directly. Answer them. Your reply also goes back to the parent agent. Your earlier tool results are not kept: read anything you need again.\n\n{history}New message:\n{}",
            batch.iter().map(|item| item.text("text").unwrap_or_default()).collect::<Vec<_>>().join("\n\n")
        );
        let author = first.at("author").as_object().cloned();
        let spec_model = agent.at("spec").get("model").filter(|model| !model.is_null()).cloned();
        let scene = Scene { bot, chat, run };
        // The person starts this turn, not the parent's: the parent turn's plugins do not hear it start or stop.
        let parent = Parent { turn: None, instruction: None, sender: Sender { author, ..Sender::default() }, follow_up: true, earlier };
        let spec = Spec {
            resume: Some((id.to_owned(), prompt)),
            body: agent.text("prompt").unwrap_or_default().to_owned(),
            label: agent.text("name").unwrap_or_default().to_owned(),
            model_override: spec_model,
            folder_override: agent.at("spec").text("folder").map(str::to_owned),
            readonly: agent.at("spec").truthy("readonly"),
            // The person dispatches this turn now, under the delegation rules as they are now.
            policy: ws.read().settings().at("orchestrationRules").clone(),
            ..Spec::default()
        };
        let sub = self.spawn(ws, &scene, parent, None, spec);
        // Its parent turn ended and let go of its workers' records: a follow-up's own goes when the last one ends.
        let (hub, ws, run_id) = (self.clone(), ws.clone(), run_id.to_owned());
        tokio::spawn(async move {
            sub.finished().await;
            let ended = ws.read().run(&run_id).is_some_and(|run| run.status != "Working");
            if ended && hub.bucket(&run_id).iter().all(|one| !one.running()) {
                hub.release_run(&run_id);
            }
        });
    }

    /// After a restart: messages that were waiting for a worker's turn to end continue it now,
    /// unless it was stopped (`held`).
    pub fn recover_subagents(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let waiting: Vec<(String, String)> = {
            let state = ws.read();
            state
                .runs()
                .iter()
                .flat_map(|run| {
                    run.extra
                        .list("agents")
                        .iter()
                        .filter(|agent| !agent.list("queued").is_empty() && !agent.truthy("held") && agent.truthy("spec") && state.chat(&run.chat_id).is_some())
                        .filter_map(|agent| Some((run.id.clone(), agent.text("id")?.to_owned())))
                        .collect::<Vec<_>>()
                })
                .collect()
        };
        for (run, id) in waiting {
            self.flush(ws, &run, &id);
        }
    }

    // ── one child ───────────────────────────────────────────────────────────────────────────────

    /// Starts the child. A follow-up continues a saved worker under its own id; anything else starts a new one.
    fn spawn(self: &Arc<Self>, ws: &Arc<Workspace>, scene: &Scene, parent: Parent, root: Option<Arc<Turn>>, spec: Spec) -> Arc<Sub> {
        let again = spec.resume.clone();
        let id = again.as_ref().map(|(id, _)| id.clone()).unwrap_or_else(|| format!("sub-{}", js::head(&uuid(), 12)));
        let started = now_ms();
        let Scene { bot, chat, run } = scene;
        let model_name_of = spec.model_override.as_ref().and_then(model_name);
        // A group speaker's view is temporary: the wake is kept on the real chat and routed back to this speaker.
        let owner_differs = chat.extra.truthy("group") && !spec.router_worker;
        let mut state_turn_cancel = None;
        let (turn, sender_tx, done) = {
            let (tx, rx) = watch::channel(false);
            // The child's own session view (see [`ChildTurn`]).
            let view = self.child_view(ws, scene, &spec, &id, &parent.sender);
            let begun = self.begin_child(
                ws,
                &parent,
                Starting {
                    chat: &chat.id,
                    run: &run.id,
                    id: &id,
                    kind: "Subagent",
                    label: &spec.label,
                    parent_bot: owner_differs.then_some(bot.id.as_str()),
                    view: Some(view),
                    bot: &bot.id,
                },
            );
            state_turn_cancel.get_or_insert(begun.cancel.clone());
            (begun, tx, rx)
        };
        let sub = Arc::new(Sub {
            id: id.clone(),
            label: spec.label.clone(),
            turn: turn.clone(),
            started,
            model: model_name_of.clone(),
            state: Mutex::new(SubState { status: "Running", ..SubState::default() }),
            done,
        });
        self.subs.lock().entry(run.id.clone()).or_default().retain(|held| held.id != id);
        self.subs.lock().entry(run.id.clone()).or_default().push(sub.clone());
        {
            let mut held = turn.state();
            if spec.enforce_readonly {
                held.more.insert("readOnlyWorker".into(), true.into());
            }
            if let Some(profile) = &spec.profile {
                held.more.insert("pluginProfile".into(), json!({"name": profile.name}));
            }
        }
        // Emit subagent.started into the parent run so the apps render it immediately.
        let effective = spec.model_override.clone().unwrap_or_else(|| {
            let state = ws.read();
            ws.engine().effective_model(ws, &state, chat)
        });
        let messageable = spec.profile.is_none()
            && !spec.router_worker
            && !spec.enforce_readonly
            && spec.parent_agent_id.is_none()
            && !owner_differs
            && !chat.extra.truthy("group")
            && !chat.extra.truthy("hostDispatch")
            && !run.extra.truthy("inbox")
            && run.panel_id.is_none()
            && run.extra.get("scheduleId").is_none_or(Value::is_null);
        {
            let mut state = ws.write();
            if again.is_none() {
                let data = json!({
                    "toolCallId": id, "instanceId": id, "agentName": spec.label, "agentDisplayName": spec.label,
                    "agentDescription": if spec.readonly { "Read-only subagent" } else { "Botkins subagent" },
                    "prompt": (self.ports.scrub)(&spec.body),
                });
                let _ = self.canvas(&mut state, root.as_ref(), &run.id, "subagent.started", &data, None);
            }
            if let Some(held) = state.run_mut(&run.id) {
                let list = held.extra.list_mut("agents");
                if let Some(agent) = list.iter_mut().find(|agent| agent.text("id") == Some(id.as_str())) {
                    if again.is_some() {
                        agent.put("status", "Running");
                        agent.put("started", started);
                        agent.put("stoppable", true);
                        agent.drop_field("finished");
                        agent.drop_field("detail");
                    } else {
                        agent.put("childWork", true);
                        agent.put("stoppable", true);
                        if let Some(parent_agent) = &spec.parent_agent_id {
                            agent.put("parentAgentId", parent_agent.as_str());
                        }
                        agent.put("model", model_name_of.clone().or_else(|| model_name(&effective)).map_or(Value::Null, Value::from));
                        if let Some(orchestration) = &spec.orchestration {
                            agent.put("orchestration", orchestration.clone());
                        }
                        if effective.truthy("reasoningEffort") {
                            agent.put("reasoningEffort", effective.at("reasoningEffort").clone());
                        }
                        if messageable {
                            let mut kept = Map::new();
                            kept.insert("botId".into(), bot.id.as_str().into());
                            if let Some(model) = &spec.model_override {
                                kept.insert("model".into(), model.clone());
                            }
                            if let Some(folder) = &spec.folder_override {
                                kept.insert("folder".into(), folder.as_str().into());
                            }
                            if spec.readonly {
                                kept.insert("readonly".into(), true.into());
                            }
                            agent.put("spec", Value::Object(kept));
                        }
                    }
                }
            }
        }
        let (hub, ws, scene, turn_for_task, sub_task) =
            (self.clone(), ws.clone(), Scene { bot: bot.clone(), chat: chat.clone(), run: run.clone() }, turn, sub.clone());
        tokio::spawn(async move {
            let result = hub.execute(&ws, &scene, &sub_task, root.as_ref(), &spec).await;
            let plan = spec.plan.clone();
            if let (Some(plan), Some(parent_turn)) = (plan, root.as_ref()) {
                hub.ports.router.settle(&ws, parent_turn, &plan, &sub_task.id);
            }
            hub.finish_child_of(&ws, &scene.chat.id, &sub_task.id, Some(result.clone()), root.as_deref());
            // What people wrote while it could not be steered continues it now. A worker that was
            // stopped stays stopped: what waits for it goes with the next message a person sends it.
            let queued = ws.read().run(&scene.run.id).is_some_and(|run| {
                run.extra.list("agents").iter().any(|agent| agent.text("id") == Some(sub_task.id.as_str()) && !agent.list("queued").is_empty())
            });
            if queued {
                if result.text("status") == Some("Stopped") {
                    let mut state = ws.write();
                    if let Some(agent) = state
                        .run_mut(&scene.run.id)
                        .and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(sub_task.id.as_str())))
                    {
                        agent.put("held", true);
                    }
                } else {
                    hub.flush(&ws, &scene.run.id, &sub_task.id);
                }
            }
            let _ = sender_tx.send(true);
            drop(turn_for_task);
        });
        sub
    }

    /// The chat as the child has it: its own session and instructions, and the marks that make it a
    /// helper (see [`ChildTurn`]).
    fn child_view(&self, ws: &Workspace, scene: &Scene, spec: &Spec, id: &str, sender: &Sender) -> Chat {
        let Scene { bot, chat, .. } = scene;
        let mut view = Map::new();
        view.insert("id".into(), chat.id.as_str().into());
        let base = chat.session_id.as_deref().filter(|id| !id.is_empty()).unwrap_or(&chat.id);
        view.insert("sessionId".into(), format!("{base}-sub-{id}").into());
        view.insert("botId".into(), bot.id.as_str().into());
        view.insert("title".into(), format!("{} \u{b7} {}", chat.title.as_deref().filter(|title| !title.is_empty()).unwrap_or("Chat"), spec.label).into());
        // Whose chat it is: a child works for the same people as its parent, never as the owner by default.
        if let Some(by) = chat.created_by.as_deref().filter(|by| !by.is_empty()) {
            view.insert("createdBy".into(), by.into());
        }
        // A Botkins Router reviewer is held to reads by its approval level, not only told to ("ask" stays "ask").
        let approval = if spec.enforce_readonly && rules::approval(&ws.read(), chat, sender, |_| "standard") != "ask" {
            Some("read".to_owned())
        } else {
            chat.approval.clone()
        };
        if let Some(approval) = approval {
            view.insert("approval".into(), approval.into());
        }
        if chat.extra.truthy("channel") {
            view.insert("channel".into(), chat.extra.at("channel").clone());
        }
        view.insert("messages".into(), json!([]));
        if let Some(project) = &chat.project_id {
            view.insert("projectId".into(), project.as_str().into());
        }
        if let Some(folder) = spec.folder_override.as_deref().or(chat.extra.filled("folder")) {
            view.insert("folder".into(), folder.into());
        }
        if chat.extra.truthy("hostDispatch") {
            view.insert("hostDispatch".into(), true.into());
        }
        if let Some(model) = &spec.model_override {
            view.insert("model".into(), model.clone());
        }
        view.insert("helper".into(), true.into());
        view.insert("subagent".into(), true.into());
        view.insert("delegationRules".into(), spec.policy.clone());
        // The child's identity to its own plugin hooks and to subagentStart/Stop.
        view.insert("subagentId".into(), id.into());
        view.insert("temporary".into(), true.into());
        view.insert("established".into(), false.into());
        view.insert("extraInstructions".into(), child_instructions(bot).into());
        if spec.enforce_readonly {
            view.insert("readOnlyWorker".into(), true.into());
        }
        view_of(view)
    }

    /// Records a canvas event on the run the parent turn works on, with that turn's live state.
    pub(crate) fn canvas(&self, state: &mut State, root: Option<&Arc<Turn>>, run: &str, kind: &str, data: &Value, agent: Option<&str>) -> bool {
        let mut held = root.map(|turn| turn.state());
        let owner = root.zip(held.as_mut()).map(|(turn, held)| (turn.as_ref(), &mut held.live));
        Self::canvas_with(state, owner, run, kind, data, agent)
    }

    fn canvas_with(state: &mut State, owner: Option<(&Turn, &mut Live)>, run: &str, kind: &str, data: &Value, agent: Option<&str>) -> bool {
        match owner {
            Some((turn, live)) => turn.change_run(state, |run| record_canvas(run, None, Some(live), kind, data, agent)).unwrap_or(false),
            None => state.run_mut(run).is_some_and(|run| record_canvas(run, None, None, kind, data, agent)),
        }
    }

    /// The child's whole life: from its place in the queue to its summary.
    #[allow(clippy::too_many_arguments)]
    async fn execute(self: &Arc<Self>, ws: &Arc<Workspace>, scene: &Scene, sub: &Arc<Sub>, root: Option<&Arc<Turn>>, spec: &Spec) -> Value {
        let Scene { chat, run, .. } = scene;
        let turn = sub.turn.clone();
        let over = |sub: &Sub| {
            let held = turn.state();
            held.stopped || held.ended || sub.state.lock().stopped_by_tool
        };
        let outcome: Result<ChildReply> = async {
            let lane = if spec.router_worker { Lane::Router } else { Lane::Helper };
            let place = ws.work.acquire(lane, false, &run.id, &turn.cancel, || turn.state().waiting = true).await;
            let _place = place.map_err(|_| Error::new("Subagent stopped before starting."))?;
            turn.state().waiting = false;
            if over(sub) || ws.is_closing() {
                return Err(Error::new("Subagent stopped before starting."));
            }
            let prompt: crate::port::PromptFn = {
                let (hub, ws, turn, sub, spec, chat_id, run_id, root_for_hooks) = (self.clone(), ws.clone(), turn.clone(), sub.clone(), spec.clone(), chat.id.clone(), run.id.clone(), root.cloned());
                Box::new(move || {
                    Box::pin(async move {
                        // Router workers cross to a secondary pool provider: real author/participants stay on the
                        // turn for local authorization, but the preamble is role-only and the whole prompt is scrubbed.
                        let whose = {
                            let state = ws.read();
                            if spec.router_worker {
                                if turn.sender.agent().is_some() { "[Helping an external agent, not the owner]" } else { "[Helping a user request in this chat]" }.to_owned()
                            } else {
                                let chat = turn.see(&state, Chat::clone);
                                ws.people(&state).speaker_line(&chat, state.run(&run_id), &turn.sender, true)
                            }
                        };
                        let root_turn = root_for_hooks.clone();
                        let identity = |extra: Value| {
                            let mut base = json!({"agentId": sub.id, "agentType": SUBAGENT_TYPE, "agentName": SUBAGENT_TYPE, "agentDisplayName": sub.label, "parentAgentId": run_id, "transcriptPath": ""});
                            if let (Some(base), Some(extra)) = (base.as_object_mut(), extra.as_object()) {
                                base.extend(extra.clone());
                            }
                            base
                        };
                        // The parent turn's plugins hear the child start, once, before its first message, and
                        // what they add goes before that message.
                        let started = match &root_turn {
                            Some(root) => hub.ports.hooks.run(root, &chat_id, "onSubagentStart", identity(json!({}))).await,
                            None => None,
                        };
                        if over_now(&turn, &sub) {
                            return Err(Error::new("Subagent stopped."));
                        }
                        let extra = started.as_ref().and_then(|out| out.filled("additionalContext")).map(|text| format!("{}\n\n", js::trim(text))).unwrap_or_default();
                        // A routed child that runs Cascade or Critique: drafters can write when this subagent is not
                        // readonly, while Critique reviewers stay strictly read-only. Nested Router workers are
                        // tagged with `parentAgentId` so the list rolls them into this task's single row.
                        let prepared = match (&spec.plan, &spec.profile, &root_turn) {
                            (Some(plan), None, Some(root)) if plan.pattern != "single" => {
                                hub.ports.router.pre_work(&ws, root, plan, PreWork { body: spec.body.clone(), readonly: spec.readonly, parent_agent_id: sub.id.clone() }).await.unwrap_or_default()
                            }
                            _ => String::new(),
                        };
                        if over_now(&turn, &sub) {
                            return Err(Error::new(if sub.state.lock().stopped_by_tool { "Subagent stopped." } else { "Parent turn stopped." }));
                        }
                        let tail = match &spec.resume {
                            Some((_, prompt)) => format!("\n\n{prompt}"),
                            None => prepared,
                        };
                        let raw = format!("{extra}{}{}{tail}", if whose.is_empty() { String::new() } else { format!("{whose}\n") }, child_task(&spec));
                        if spec.profile.is_some() && !root_turn.as_ref().is_some_and(|root| hub.ports.hooks.authorized(root)) {
                            return Err(Error::new("This plugin profile is no longer available."));
                        }
                        let prompt = if spec.router_worker { (hub.ports.scrub)(&raw) } else { raw };
                        check_rules(&ws.read(), &spec.policy)?;
                        Ok(prompt)
                    })
                })
            };
            let ready: Option<Arc<dyn Fn() + Send + Sync>> = (spec.resume.is_some() || ws.read().run(&run.id).is_some_and(|run| run.extra.list("agents").iter().any(|agent| agent.text("id") == Some(sub.id.as_str()) && agent.truthy("spec")))).then(|| {
                let (hub, ws, run_id, id) = (self.clone(), ws.clone(), run.id.clone(), sub.id.clone());
                Arc::new(move || hub.flush(&ws, &run_id, &id)) as Arc<dyn Fn() + Send + Sync>
            });
            let child = ChildTurn {
                turn: turn.clone(),
                holder: None,
                discard: true,
                events: self.subagent_events(ws, scene, sub, root, spec),
                model: {
                    let (ws, run_id, id) = (ws.clone(), run.id.clone(), sub.id.clone());
                    Arc::new(move |live: &Value| {
                        if let Some(effort) = live.filled("reasoningEffort") {
                            let mut state = ws.write();
                            if let Some(agent) = state.run_mut(&run_id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(id.as_str())))
                                && !agent.truthy("reasoningEffort") {
                                    agent.put("reasoningEffort", effort);
                                }
                        }
                    })
                },
                ready,
                prompt,
            };
            let reply = self.ports.engine.run_child(ws, child).await;
            turn.state().steer = None;
            let reply = reply?;
            if over(sub) {
                return Err(Error::new(if sub.state.lock().stopped_by_tool { "Subagent stopped." } else { "Parent turn stopped." }));
            }
            if reply.text.is_empty() {
                return Err(Error::new("Subagent returned an empty reply."));
            }
            let mut text = reply.text.clone();
            // subagentStop once, when the child has answered (not when it failed or was stopped). A
            // plugin's answer can only rewrite the reply (modifiedResponse).
            if let Some(root) = root {
                let stop = self
                    .ports
                    .hooks
                    .run(root, &chat.id, "onSubagentStop", json!({"agentId": sub.id, "agentType": SUBAGENT_TYPE, "agentName": SUBAGENT_TYPE, "agentDisplayName": sub.label, "parentAgentId": run.id,
                        "transcriptPath": "", "stopReason": "end_turn", "stopHookActive": false, "response": text}))
                    .await;
                if over(sub) {
                    return Err(Error::new(if sub.state.lock().stopped_by_tool { "Subagent stopped." } else { "Parent turn stopped." }));
                }
                if let Some(modified) = stop.as_ref().and_then(|out| out.filled("modifiedResponse")) {
                    text = modified.to_owned();
                }
            }
            Ok(ChildReply { text, ..reply })
        }
        .await;
        match outcome {
            Ok(reply) => {
                let scrubbed = js::head(&(self.ports.scrub)(&reply.text), RESULT_MAX).to_owned();
                self.settle_sub(ws, scene, sub, root, "Done", Some(scrubbed), None, None, true);
            }
            Err(error) => {
                let cancelled = over(sub);
                let said = if error.message().is_empty() { "Failed" } else { error.shown() };
                let said = js::head(&(self.ports.scrub)(said), 600).to_owned();
                // The person reads a plain sentence. The bot that asked for the work reads what the computer said too, so that it
                // can do something about it.
                let why = error.cause().filter(|_| !cancelled).map(|cause| (self.ports.explain)(cause)).filter(|why| !why.is_empty());
                let told = why.map(|why| js::head(&format!("{said} {why}"), 600).to_owned());
                self.settle_sub(ws, scene, sub, root, if cancelled { "Stopped" } else { "Failed" }, None, Some(said), told, false);
            }
        }
        sub.summary()
    }

    /// Records how the child ended on its row, in the run and for the apps.
    #[allow(clippy::too_many_arguments)]
    fn settle_sub(
        &self,
        ws: &Arc<Workspace>,
        scene: &Scene,
        sub: &Arc<Sub>,
        root: Option<&Arc<Turn>>,
        status: &'static str,
        reply: Option<String>,
        error: Option<String>,
        // What the bot reads in place of `error`, when there is more for it to know.
        told: Option<String>,
        completed: bool,
    ) {
        let mut guard = ws.write();
        let state = &mut *guard;
        // Neither a reply nor an error is for a different audience. Hold this decision until the
        // summary and the corresponding activity in the chat have both been written.
        let mut held = root.map(|turn| turn.state());
        let private = held.as_ref().is_some_and(|held| held.more.truthy("discardPrivateOutput"));
        let (reply, error, told) = if private { (None, None, None) } else { (reply, error, told) };
        let owner = root.zip(held.as_mut()).map(|(turn, held)| (turn.as_ref(), &mut held.live));
        {
            let mut state = sub.state.lock();
            state.status = status;
            state.finished = Some(now_ms());
            state.reply = reply.clone();
            state.error = told.or_else(|| error.clone());
        }
        if completed {
            let data = json!({"toolCallId": sub.id, "result": reply});
            Self::canvas_with(state, owner, &scene.run.id, "subagent.completed", &data, None);
            // Its answer is its `result`: the same words are not kept a second time as its last message.
            if let Some(agent) =
                state.run_mut(&scene.run.id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(sub.id.as_str())))
            {
                let last = agent.list("messages").last().cloned();
                if let (Some(last), Some(reply)) = (last, &reply)
                    && last.text("role") == Some("assistant")
                    && last.text("text") == Some(js::head(js::trim(reply), INTERIM_MAX))
                {
                    agent.list_mut("messages").pop();
                }
                if agent.list("messages").is_empty() {
                    agent.drop_field("messages");
                }
            }
        } else if status == "Stopped" {
            Self::canvas_with(state, owner, &scene.run.id, "subagent.completed", &json!({"toolCallId": sub.id, "stopped": true}), None);
        } else {
            Self::canvas_with(state, owner, &scene.run.id, "subagent.failed", &json!({"toolCallId": sub.id, "error": error}), None);
        }
    }

    /// What the child's session does, recorded on the parent's run for the apps.
    fn subagent_events(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        scene: &Scene,
        sub: &Arc<Sub>,
        root: Option<&Arc<Turn>>,
        spec: &Spec,
    ) -> Arc<dyn Fn(&Value) + Send + Sync> {
        let (hub, ws, run_id, id, root) = (self.clone(), ws.clone(), scene.run.id.clone(), sub.id.clone(), root.cloned());
        let provider = spec.model_override.as_ref().and_then(|model| model.text("provider").map(str::to_owned));
        let own_live = Mutex::new(Live::default());
        Arc::new(move |event: &Value| {
            let kind = event.text("type").unwrap_or_default();
            let data = event.at("data");
            let nested = event.filled("agentId").is_some();
            let discard = || root.as_deref().is_some_and(discarded);
            if discard() {
                return;
            }
            if kind.starts_with("tool.") {
                // Secrets are taken out while nothing is held: every other chat goes on meanwhile.
                let _recording = root.as_ref().map(|turn| turn.recording.lock());
                record_activity_apart(
                    |look| {
                        let state = ws.read();
                        match &root {
                            Some(turn) => {
                                let held = turn.state();
                                turn.run(&state, |run| look(run, &held.live));
                            }
                            None => {
                                if let Some(run) = state.run(&run_id) {
                                    look(run, &own_live.lock());
                                }
                            }
                        }
                    },
                    |record| {
                        let mut state = ws.write();
                        match &root {
                            Some(turn) => {
                                // Access to the owning chat may have changed during scrubbing.
                                let mut held = turn.state();
                                if held.more.truthy("discardPrivateOutput") {
                                    return;
                                }
                                turn.change_run(&mut state, |run| record(run, &mut held.live));
                            }
                            None => {
                                if let Some(run) = state.run_mut(&run_id) {
                                    record(run, &mut own_live.lock());
                                }
                            }
                        }
                    },
                    kind,
                    data,
                    Some(&id),
                    &mut || {},
                    &*hub.ports.scrub,
                );
                return;
            }
            let mut guard = ws.write();
            let state = &mut *guard;
            if discard() {
                return;
            }
            if kind == "assistant.intent" && !nested {
                hub.canvas(state, root.as_ref(), &run_id, kind, data, Some(&id));
            } else if kind == "assistant.usage" {
                // A worker on another provider is billed as that provider bills it, never as the parent.
                let parent_provider = state.run(&run_id).and_then(|run| run.model.as_ref().and_then(|model| model.text("provider").map(str::to_owned)));
                let mut own = data.clone();
                if let Some(provider) = provider.as_ref().filter(|provider| Some(*provider) != parent_provider.as_ref()) {
                    own.put("workerProvider", provider.as_str());
                }
                if let Some(run) = state.run_mut(&run_id) {
                    record_canvas(run, None, None, kind, &own, Some(&id));
                }
            } else if (kind == "assistant.reasoning_delta" || kind == "assistant.reasoning") && !nested {
                if let Some(agent) =
                    state.run_mut(&run_id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(id.as_str())))
                {
                    record_child_reasoning(agent, kind, data, &*hub.ports.scrub);
                }
            } else if kind == "assistant.message"
                && !nested
                && let Some(content) = data.text("content").filter(|content| !js::trim(content).is_empty())
                && let Some(agent) =
                    state.run_mut(&run_id).and_then(|run| run.extra.list_mut("agents").iter_mut().find(|agent| agent.text("id") == Some(id.as_str())))
                && agent.truthy("spec")
            {
                // What it says between its steps reads as its messages in its own chat.
                let mut said = Map::new();
                said.insert("role".into(), "assistant".into());
                said.insert("text".into(), js::head(&(hub.ports.scrub)(js::trim(content)), INTERIM_MAX).into());
                said.insert("time".into(), now_ms().into());
                if !data.at("messageId").is_null() {
                    said.insert("messageId".into(), data.at("messageId").clone());
                }
                let messages = agent.list_mut("messages");
                let same = messages.last().is_some_and(|last| {
                    last.text("role") == Some("assistant") && !last.at("messageId").is_null() && last.at("messageId") == said.at("messageId")
                });
                if same {
                    if let Some(last) = messages.last_mut().and_then(Value::as_object_mut) {
                        last.extend(said);
                    }
                } else {
                    messages.push(Value::Object(said));
                }
                if messages.len() > MESSAGES_KEPT {
                    let drop = messages.len() - MESSAGES_KEPT;
                    messages.drain(0..drop);
                }
            }
        })
    }
}

/// The first message waiting for a worker that is from the person its turn works for.
fn next_queued(state: &State, run_id: &str, id: &str, mine: &Value) -> Option<Value> {
    let run = state.run(run_id)?;
    let agent = run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(id))?;
    agent.list("queued").iter().find(|item| sender_key(item) == sender_key(mine)).cloned()
}

fn over_now(turn: &Turn, sub: &Sub) -> bool {
    let held = turn.state();
    held.stopped || held.ended || sub.state.lock().stopped_by_tool
}

/// The Subagents tools of a turn, for the registry.
pub struct SubagentTools(pub Arc<Hub>);

impl ToolSource for SubagentTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        self.0.subagent_tools(ws, turn)
    }
}
