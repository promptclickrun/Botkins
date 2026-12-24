//! The five tools a bot is given for the apps of this computer, and the approval each action needs.
//!
//! Follows `ComputerUse.tools` in computer-use.mjs. Only on when the person turned computer use on, only in an owner chat, never in a
//! helper's chat. Every call is one at a time with the takeover gate, and ends when the turn does or the setting is turned off.

use std::{sync::Arc, time::Duration};

use bk_base::{Error, Json, Result, Value, js, json};
use bk_core::{Answer, Tool, ToolSource, Turn, Use, Workspace};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::{
    Abort, Signal,
    act::{ACTIONS, DELIVERY_MODES, NON_REMEMBERED, summarize_action},
    computer::{ComputerUse, Context, Who},
    sequence::{SEQUENCE_DESCRIPTION, require_sequence_access, run_sequence, sequence_parameters},
    tasks::{own, uses_computer_model},
    tree::format_visible_text,
};

/// How often a running call looks at whether its turn is still on.
const TURN_WATCH: Duration = Duration::from_millis(200);

/// What a task that drives these tools by itself brings: its own stop, and a check before every input.
#[derive(Clone)]
pub struct Control {
    pub signal: Signal,
    pub check: Arc<dyn Fn() -> Result<()> + Send + Sync>,
}

/// One turn's use of the tools.
#[derive(Clone)]
pub struct Session {
    pub computer: Arc<ComputerUse>,
    pub ws: Arc<Workspace>,
    pub turn: Arc<Turn>,
    pub control: Option<Control>,
}

/// Ends the look at the turn when the call ends.
struct Watch(JoinHandle<()>);

impl Drop for Watch {
    fn drop(&mut self) {
        self.0.abort();
    }
}

impl Session {
    /// For a tool call.
    pub fn of(computer: &Arc<ComputerUse>, used: &Use) -> Self {
        Self { computer: computer.clone(), ws: used.ws.clone(), turn: used.turn.clone(), control: None }
    }

    fn is_active(&self) -> bool {
        self.turn.is_live() && !self.ws.is_closing() && self.turn.run(&self.ws.read(), |_| ()).is_some()
    }

    fn is_member(&self) -> bool {
        let state = self.ws.read();
        self.turn.see(&state, |chat| self.ws.people(&state).access(chat, &self.turn.sender).member)
    }

    /// Whose work it is.
    pub fn who(&self) -> Who {
        let state = self.ws.read();
        let bot = state.bot(&self.turn.speaking());
        Who { bot_id: Some(self.turn.speaking()), bot_name: bot.map(|bot| bot.name.clone()) }
    }

    /// Refuses when this turn can't use computer control now.
    pub fn check_active(&self) -> Result<()> {
        if !self.is_active() {
            return Err(Error::new("This turn is no longer active."));
        }
        if self.is_member() {
            return Err(Error::new("Computer use requires an owner chat."));
        }
        if !self.computer.enabled() {
            return Err(Error::new("Computer use was turned off in Settings."));
        }
        let realtime = json::truthy(&self.computer.setting("realtimeComputerUse"));
        if realtime || (self.control.is_none() && uses_computer_model(&self.computer.settings())) {
            return Err(Error::new("Use computer_task for the configured computer model."));
        }
        match &self.control {
            Some(control) => (control.check)(),
            None => Ok(()),
        }
    }

    /// Runs one call: it ends when the turn does, when computer use is turned off, or when the person takes over.
    pub async fn with_turn_signal<T, F, Fut>(&self, work: F) -> Result<T>
    where
        F: FnOnce(Signal) -> Fut,
        Fut: std::future::Future<Output = Result<T>>,
    {
        self.check_active()?;
        let gone = Abort::new();
        let turn = Signal::of(&self.turn.cancel);
        let signal = match &self.control {
            Some(control) => Signal::any(&[&gone.signal(), &turn, &control.signal]),
            None => Signal::any(&[&gone.signal(), &turn]),
        };
        // Only while the call runs.
        let me = self.clone();
        let ender = gone.clone();
        let _watch = Watch(tokio::spawn(async move {
            loop {
                tokio::time::sleep(TURN_WATCH).await;
                if !me.is_active() || !me.computer.enabled() {
                    ender.abort(Error::new("The operation was aborted."));
                    break;
                }
            }
        }));
        self.computer.with_control(Some(&signal), work).await
    }

    fn check_step(&self, step: bool) -> Result<()> {
        self.check_active()?;
        if step {
            let (ws, turn, scope) = (&self.ws, &self.turn, &self.computer.neighbours.scope);
            require_sequence_access(|tool| scope.allowed(ws, turn, tool), false)?;
        }
        Ok(())
    }

    /// One action: checked, shown to the person, and only after they allow it, made. `step` is `(index, count)` inside a sequence.
    pub async fn approved_act(&self, args: &Value, signal: &Signal, step: Option<(usize, usize)>) -> Result<Value> {
        let is_step = step.is_some();
        self.check_step(is_step)?;
        let (validated, binding) = self.computer.preflight_act(args, Some(signal), is_step).await?;
        self.check_step(is_step)?;
        let action = validated.text("action").unwrap_or_default().to_owned();
        let summary = summarize_action(&validated);
        let typed = action == "type_text" || action == "set_value";
        let text = if typed { format_visible_text(validated.at("text"), 200) } else { String::new() };
        let remembered = NON_REMEMBERED.contains(&action.as_str());
        let pid = js::string(validated.at("pid"));
        let delivery = js::string(validated.at("delivery_mode"));
        let mut detail = vec![
            match &binding.app {
                Some(app) => format!("App: {app} (PID {pid})"),
                None => format!("PID: {pid}"),
            },
            format!("Window: {}", binding.window_title.clone().unwrap_or_else(|| js::string(validated.at("window_id")))),
        ];
        if typed {
            detail.push(format!("Text: {text}"));
        }
        if action == "drag" {
            let at = |key: &str| js::number(js::round(js::to_number(validated.at(key))));
            detail.push(format!("Drag: ({}, {}) to ({}, {})", at("x"), at("y"), at("to_x"), at("to_y")));
        }
        if is_step {
            detail.push(format!("Check: {}", js::string(validated.at("expect"))));
        }
        detail.push(format!("Delivery: {delivery}{}", if delivery == "background" { " (leaves your pointer untouched)" } else { "" }));
        let mut request = bk_base::Map::new();
        request.insert("kind".into(), "custom-tool".into());
        request.insert("toolName".into(), "computer_act".into());
        request.insert("label".into(), "Computer action".into());
        request.insert("host".into(), "This computer".into());
        request.insert(
            "title".into(),
            match step {
                Some((index, count)) => format!("Step {index} of {count}: {summary}"),
                None => summary.clone(),
            }
            .into(),
        );
        if remembered {
            request.insert("risk".into(), "high".into());
        }
        request.insert("detail".into(), detail.join("\n").into());
        request.insert("preview".into(), if typed { format!("{action}: \"{text}\"") } else { summary }.into());
        request.insert("readOnly".into(), false.into());
        if !is_step && !remembered {
            request.insert("remember".into(), json!(["Allow computer actions in this chat", "computer_act"]));
        }
        let cancel = CancellationToken::new();
        let _closes = cancel.clone().drop_guard();
        let asked = self.ws.asks.permission(&self.ws, &self.turn, Value::Object(request), &cancel);
        let decision = tokio::select! {
            biased;
            why = signal.stopped() => return Err(why),
            decision = asked => decision?,
        };
        signal.check()?;
        if !json::truthy(decision.at("allow")) {
            return Err(Error::new("The person declined this computer action."));
        }
        self.check_step(is_step)?;
        let me = self.clone();
        // `interactive` is said only when a card was shown and answered.
        let unasked = !json::truthy(decision.at("interactive"));
        let context = Context { who: self.who(), active: Some(Arc::new(move || me.check_step(is_step))), unasked };
        self.computer.act(&validated, Some(&binding), &context, Some(signal)).await
    }

    /// One tool by its operation: "apps", "observe", "act", "sequence" or "desktop". The answer is JSON text, as a tool gives it.
    pub async fn call(&self, op: &str, args: Value) -> Result<Value> {
        let (computer, who, me) = (self.computer.clone(), self.who(), self.clone());
        let result = self
            .with_turn_signal(|signal| async move {
                match op {
                    "apps" => computer.apps(Some(&args), Some(&signal)).await,
                    "observe" => computer.observe(&args, &who, Some(&signal)).await,
                    "act" => me.approved_act(&args, &signal, None).await,
                    "sequence" => me.sequence(&args, &signal).await,
                    _ => computer.desktop(&args, &who, Some(&signal)).await,
                }
            })
            .await?;
        Ok(Value::String(js::stringify(&result)))
    }

    /// `computer_sequence`.
    pub async fn sequence(&self, args: &Value, signal: &Signal) -> Result<Value> {
        let (me, signal) = (self.clone(), signal.clone());
        run_sequence(args, move |step, index, count| {
            let (me, signal) = (me.clone(), signal.clone());
            async move { me.approved_act(&step, &signal, Some((index, count))).await }
        })
        .await
    }
}

/// What gives the tools.
pub struct ComputerTools {
    computer: Arc<ComputerUse>,
}

impl ComputerTools {
    /// Gives the tools of `computer`.
    pub fn new(computer: Arc<ComputerUse>) -> Self {
        Self { computer }
    }

    /// The tools whatever the turn: for a list of what exists.
    pub fn catalog(&self) -> Vec<Tool> {
        let mut tools = definitions(&self.computer);
        tools.push(self.computer.sessions.task_tool(&self.computer, None));
        tools
    }
}

impl ToolSource for ComputerTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        if !self.computer.enabled() {
            return Vec::new();
        }
        {
            let state = ws.read();
            if turn.see(&state, |chat| chat.extra.truthy("helper") || ws.people(&state).access(chat, &turn.sender).member) {
                return Vec::new();
            }
        }
        if !uses_computer_model(&self.computer.settings()) {
            return definitions(&self.computer);
        }
        // With a computer model of its own, a routed task is the only driver the parent is given.
        if own(ws, turn) { vec![self.computer.sessions.task_tool(&self.computer, None)] } else { Vec::new() }
    }
}

fn tool<F, Fut>(name: &str, description: &str, parameters: Value, computer: &Arc<ComputerUse>, run: F) -> Tool
where
    F: Fn(Session, Value) -> Fut + Send + Sync + 'static,
    Fut: std::future::Future<Output = Result<Value>> + Send + 'static,
{
    let (computer, run) = (computer.clone(), Arc::new(run));
    Tool::new(name, description, parameters, move |used: Use| {
        let session = Session::of(&computer, &used);
        let run = run.clone();
        async move { run(session, used.args).await.map(|value| Answer::Text(value.as_str().map(str::to_owned).unwrap_or_else(|| js::stringify(&value)))) }
    })
    .family("computerUse")
}

/// The five tools.
pub(crate) fn definitions(computer: &Arc<ComputerUse>) -> Vec<Tool> {
    vec![
        tool(
            "computer_apps",
            "List running desktop applications and their PIDs/windows on this computer. Read-only. By default returns only apps with at least one visible window, sorted with the active app first, as { apps, totalCount, omittedBackground }. Pass query to filter by app name or window title (case-insensitive), limit to cap results (default 50), or include_background: true to include windowless daemons. Call this first to find an app's pid before computer_observe.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "include_background": {"type": "boolean", "description": "Include background or windowless processes (default false)."},
                    "query": {"type": "string", "description": "Optional case-insensitive substring filter matching app name or window title."},
                    "limit": {"type": "integer", "minimum": 1, "maximum": 500, "description": "Maximum number of apps to return (default 50)."},
                },
            }),
            computer,
            |session, args| async move { session.call("apps", args).await },
        ),
        tool(
            "computer_observe",
            "Inspect one native desktop app window via its accessibility tree (get_window_state) and return element_token handles for computer_act. Snapshot-scoped tokens rotate on re-observation, so pass the latest element_token and re-observe if the UI changes. Pass window_id when an app has multiple windows. Omits screenshot pixels by default to save context; set include_screenshot: true only when you need to visually verify layout.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["pid"],
                "properties": {
                    "pid": {"type": "integer", "minimum": 1, "description": "Process ID from computer_apps."},
                    "window_id": {"type": "string", "description": "Optional window identifier when an app has multiple windows."},
                    "include_screenshot": {"type": "boolean", "description": "Include base64 screenshot image in the tool result (default false)."},
                    "max_depth": {"type": "integer", "minimum": 1, "maximum": 20},
                    "query": {"type": "string", "description": "Optional filter for matching elements."},
                },
            }),
            computer,
            |session, args| async move { session.call("observe", args).await },
        ),
        tool(
            "computer_act",
            "Perform one native desktop UI action on an app window (click, double_click, right_click, type_text, press_key, hotkey, scroll, drag, set_value). Prefer an element_token from computer_observe over raw x/y pixels; tokens are tied to the observed window and pid, so re-observe if stale. Defaults to delivery_mode: \"background\" so the person's mouse and focus stay untouched; retry with delivery_mode: \"foreground\" only when escalation.suggested is true or the platform rejects background delivery. Never use type_text or set_value on password/secure fields: use use_credential with operation: \"native_fill\" for saved vault entries or request_secure_input with operation: \"native_fill\" for one-time secrets. Returns cua-driver effect and escalation fields verbatim.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "required": ["action", "pid"],
                "properties": {
                    "action": {"type": "string", "enum": ACTIONS},
                    "pid": {"type": "integer", "minimum": 1},
                    "window_id": {"type": "string"},
                    "element_token": {"type": "string"},
                    "x": {"type": "number"},
                    "y": {"type": "number"},
                    "to_x": {"type": "number"},
                    "to_y": {"type": "number"},
                    "text": {"type": "string"},
                    "key": {"type": "string"},
                    "keys": {"type": "array", "items": {"type": "string"}, "minItems": 1, "maxItems": 6},
                    "delta_x": {"type": "number"},
                    "delta_y": {"type": "number"},
                    "delivery_mode": {"type": "string", "enum": DELIVERY_MODES},
                    "allow_fallback": {"type": "boolean"},
                },
            }),
            computer,
            |session, args| async move { session.call("act", args).await },
        ),
        tool(
            "computer_sequence",
            SEQUENCE_DESCRIPTION,
            sequence_parameters(false),
            computer,
            |session, args| async move { session.call("sequence", args).await },
        ),
        tool(
            "computer_desktop",
            "Read visible windows and available display metadata. Set include_screenshot: true only when you need a full desktop image via get_desktop_state.",
            json!({
                "type": "object",
                "additionalProperties": false,
                "properties": {
                    "include_screenshot": {"type": "boolean", "description": "Include base64 screenshot image in the tool result (default false)."},
                },
            }),
            computer,
            |session, args| async move { session.call("desktop", args).await },
        ),
    ]
}
