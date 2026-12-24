//! What this crate needs from the parts of the host around it.
//!
//! Teamwork opens a session for a view of the chat and sends to it ([`ChildEngine`]); the rest are
//! small questions to features that other crates answer (the router, the delegation rules, plugin
//! hooks, the Inbox of outside agents, the Task Board, computer control and the link to the owner's
//! other computers). Each has an answer for a host that doesn't have the feature, so the crate works
//! alone and a test can replace one part.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json};
use bk_core::{BoxFuture, Tool, Turn, Workspace};
use bk_state::{Chat, State};
use tokio_util::sync::CancellationToken;

/// Takes secrets out of text before it is kept or shown (`ws.scrubOutput`).
pub type Scrub = Arc<dyn Fn(&str) -> String + Send + Sync>;

// ── the turn engine ─────────────────────────────────────────────────────────────────────────────

/// Where the conversation of a child's session is kept, and so which session continues.
#[derive(Clone, Debug)]
pub enum Place {
    /// `chat.helpers[bot]`: what a teammate keeps for one chat.
    Chat { chat: String, bot: String },
    /// `state.scopedHelpers[session_id]`: what a teammate keeps for one task, Epic or project.
    Scoped,
    /// `routes[slug]` of another place: the session for an ask that runs on a model other than the
    /// teammate's own.
    Route { base: Box<Place>, slug: String },
    /// Nothing is kept. The record lives as long as the child.
    Fresh(Arc<parking_lot::Mutex<Value>>),
}

/// The session a teammate answers in: its id, and the record that holds what the harness needs to
/// continue it.
///
/// The record is a JSON object. The engine reads and writes these keys on it, as the view of the
/// chat used to: `established`, `sessionProvider`, `sessions`, `restartSession`, `sessionFolder`,
/// `forkContext` and `messages` (the exchange so far).
#[derive(Clone, Debug)]
pub struct Holder {
    pub session_id: String,
    pub place: Place,
    /// A one-shot: the session is thrown away after the reply.
    pub fresh: bool,
}

impl Holder {
    /// The record, as it is now.
    pub fn read(&self, state: &State) -> Option<Value> {
        let mut found = None;
        self.visit(state, &mut |record| found = Some(record.clone()));
        found
    }

    fn visit(&self, state: &State, then: &mut dyn FnMut(&Value)) {
        fn walk<'a>(holder: &Holder, place: &Place, state: &'a State) -> Option<&'a Value> {
            match place {
                Place::Chat { chat, bot } => state.chat(chat)?.extra.at("helpers").get(bot),
                Place::Scoped => state.key("scopedHelpers").get(&holder.session_id),
                Place::Route { base, slug } => walk(holder, base, state)?.at("routes").get(slug),
                Place::Fresh(_) => None,
            }
        }
        if let Place::Fresh(record) = &self.place {
            then(&record.lock());
        } else if let Some(record) = walk(self, &self.place, state) {
            then(record);
        }
    }

    /// Changes the record, making it when it isn't there. The state changes with it.
    pub fn update<T>(&self, state: &mut State, change: impl FnOnce(&mut Value) -> T) -> Option<T> {
        fn walk<'a>(holder: &Holder, place: &Place, state: &'a mut State) -> Option<&'a mut Value> {
            match place {
                Place::Chat { chat, bot } => {
                    let helpers = state.chat_mut(chat)?.extra.object_mut("helpers");
                    Some(helpers.entry(bot.clone()).or_insert_with(|| json!({"established": false})))
                }
                Place::Scoped => {
                    let held = state.key_mut("scopedHelpers");
                    Some(held.fields().entry(holder.session_id.clone()).or_insert_with(|| json!({"established": false})))
                }
                Place::Route { base, slug } => {
                    let base = walk(holder, base, state)?;
                    let routes = base.fields().object_mut("routes");
                    let sid = holder.session_id.clone();
                    Some(routes.entry(slug.clone()).or_insert_with(|| json!({"established": false, "sessionId": sid})))
                }
                Place::Fresh(_) => None,
            }
        }
        if let Place::Fresh(record) = &self.place {
            return Some(change(&mut record.lock()));
        }
        walk(self, &self.place, state).map(change)
    }
}

/// How a child ended well.
#[derive(Clone, Debug, Default)]
pub struct ChildReply {
    pub text: String,
    /// The session was lost and its journal held the whole answer: the text is that answer.
    pub recovered: bool,
    /// The provider the session ran on (`session.providerId`).
    pub provider: Option<String>,
}

/// Prepares what to send, once the session is open. It may refuse (the session is then thrown away)
/// and gives the prompt.
pub type PromptFn = Box<dyn FnOnce() -> BoxFuture<Result<String>> + Send>;

/// One child of a turn: a teammate's work on an ask, a subagent, or a request from another computer.
///
/// The engine opens a session for `turn.view` (the chat as the child has it: its own session id and
/// instructions, `helper`/`subagent`/`hostDispatch`/`temporary` marks, its model), as it does for a
/// turn of a chat. It does the same things for it with these differences:
/// - the child's tools are the ones of the view's marks; a child has no team, no subagents and asks
///   the person nothing (`helper`), and a view with `readOnlyWorker` is held to reads;
/// - approvals and questions are asked in the chat `turn.chat_id`, as the bot `turn.view.bot_id`,
///   and a card is tied to `turn` (`ws.asks`);
/// - `approvals` of the real chat `turn.chat_id` are the child's too, unless the view has
///   `readOnlyWorker`, which has its own empty memory;
/// - `holder` is where it keeps the session's record ([`Holder`]); a child without one keeps nothing;
/// - the run is `turn.run_id` (in the state) or `turn.own_run`, and what the session does is
///   recorded through `events`, not by the engine.
pub struct ChildTurn {
    /// The child's turn: `child_id`, `view` and `own_run` set, a token that ends when it is stopped.
    pub turn: Arc<Turn>,
    pub holder: Option<Holder>,
    /// Throws the session away when the child ends, however it ended. The session is thrown away
    /// also when the child fails and wasn't stopped, and when [`PromptFn`] refuses.
    pub discard: bool,
    /// Called with every event of the session (`tool.*`, `assistant.*`, `user.message`).
    pub events: Arc<dyn Fn(&Value) + Send + Sync>,
    /// Called once, with the session's live model (`{ model, reasoningEffort }`), when it has one.
    pub model: Arc<dyn Fn(&Value) + Send + Sync>,
    /// Called once when the session can take a message while it works, if the harness can do that
    /// without interrupting the turn. The engine has put `turn.state().steer` by then.
    pub ready: Option<Arc<dyn Fn() + Send + Sync>>,
    /// The first message, asked for after the session is open.
    pub prompt: PromptFn,
}

/// What a child needs of the engine.
///
/// `run_child` opens the session, takes the prompt, sends it and waits for the whole reply. It ends
/// with an error when `turn.cancel` ends (the person stopped the child), when the session fails, or
/// when the reply is empty. It closes the session either way, and aborts it when `turn.cancel`
/// ends. When the session is lost and its journal has the finished answer, it gives that as the
/// reply with `recovered` set.
pub trait ChildEngine: Send + Sync {
    /// Deletes the sessions at their providers: `(key, record)` of each scoped session that is gone.
    fn forget_sessions(&self, _gone: Vec<(String, Value)>) {}

    fn run_child(&self, ws: &Arc<Workspace>, child: ChildTurn) -> BoxFuture<Result<ChildReply>>;
}

struct NoEngine;

impl ChildEngine for NoEngine {
    fn run_child(&self, _ws: &Arc<Workspace>, _child: ChildTurn) -> BoxFuture<Result<ChildReply>> {
        Box::pin(async { Err(Error::new("This host can't run a bot's turn.")) })
    }
}

// ── the router and the delegation rules ─────────────────────────────────────────────────────────

/// What the Botkins Router decided for one child.
#[derive(Clone, Debug, Default)]
pub struct Plan {
    /// The model it picked, when it picked one.
    pub selection: Option<Value>,
    /// "single", "cascade" or "critique".
    pub pattern: String,
    /// `{ level, depth, pattern, ... }`, which the card of the child shows.
    pub trace: Map,
}

/// What the router is asked for a child.
pub struct Dispatch {
    /// "teammate" or "subagent".
    pub kind: &'static str,
    pub body: String,
    /// What the caller named: `{ selection?, effort?, pattern? }`.
    pub explicit: Value,
    /// A reviewer specialist's own model, kept unless the caller named another.
    pub keep_specialist_model: Option<Value>,
}

/// The read-only work a router does before a child answers.
pub struct PreWork {
    pub body: String,
    pub readonly: bool,
    /// The row its workers roll up into.
    pub parent_agent_id: String,
}

pub trait Router: Send + Sync {
    /// Decides model, effort and pattern of a child of a routed turn. Nothing for a turn that isn't.
    fn plan(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _dispatch: Dispatch) -> BoxFuture<Result<Option<Plan>>> {
        Box::pin(async { Ok(None) })
    }
    /// Runs the draft and the reviews of a "cascade" or "critique", and gives what they wrote.
    fn pre_work(&self, _ws: &Arc<Workspace>, _child: &Arc<Turn>, _plan: &Plan, _work: PreWork) -> BoxFuture<Result<String>> {
        Box::pin(async { Ok(String::new()) })
    }
    /// A child that the plan was for ended.
    fn settle(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _plan: &Plan, _child: &str) {}
    /// The model a router's virtual model stands for now.
    fn resolve(&self, _selection: &Value) -> Option<Value> {
        None
    }
}

/// What the owner's delegation rules decided for one child.
#[derive(Clone, Debug, Default)]
pub struct Resolved {
    pub selection: Option<Value>,
    pub trace: Option<Value>,
}

pub trait Rules: Send + Sync {
    /// Whether any rule applies to a child with this role, bot and work type.
    fn governs(&self, _state: &State, _role: &str, _bot: &str, _work_type: Option<&str>) -> bool {
        false
    }
    /// Applies the rules to the model and effort a child would use. `context` has `role`, `botId`,
    /// `workType`, `plan`, `selection`, `requestedEffort`, `human`, `attachments` and `source`.
    fn resolve(&self, _ws: &Arc<Workspace>, context: Value) -> BoxFuture<Result<Resolved>> {
        let selection = context.get("selection").cloned().filter(|selection| !selection.is_null());
        Box::pin(async move { Ok(Resolved { selection, trace: None }) })
    }
    /// Asks the owner to allow one exception. Refuses when they decline.
    fn confirm(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _selection: Option<&Value>, _description: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Err(Error::new("Only an active, private owner chat can request this change.")) })
    }
}

// ── plugins ─────────────────────────────────────────────────────────────────────────────────────

/// A plugin's agent profile a subagent can take on.
#[derive(Clone, Debug, PartialEq)]
pub struct Profile {
    pub name: String,
    pub description: String,
    pub body: String,
}

pub trait Hooks: Send + Sync {
    /// The profiles the turn's plugins offer, by lowercase name.
    fn profiles(&self, _turn: &Arc<Turn>) -> Vec<Profile> {
        Vec::new()
    }
    /// Whether the plugins the turn started with may still be used.
    fn authorized(&self, _turn: &Arc<Turn>) -> bool {
        true
    }
    /// Runs one of the turn's plugin hooks (`onSubagentStart`, `onSubagentStop`). A hook that fails
    /// or isn't there says nothing.
    fn run(&self, _turn: &Arc<Turn>, _session: &str, _name: &str, _input: Value) -> BoxFuture<Option<Value>> {
        Box::pin(async { None })
    }
    /// Whether the bot's tool policy has this family or tool on, as "always" or "deferred". Asked with the state held.
    fn allows(&self, _ws: &Arc<Workspace>, _state: &State, _turn: &Arc<Turn>, _tool: &str) -> bool {
        true
    }
    /// Whether a child on this model runs on the Botkins harness, which a plugin profile needs.
    fn runs_profiles(&self, _selection: Option<&Value>) -> bool {
        true
    }
    /// A turn starts in this chat (`ws.plugins.turnStarted`).
    fn turn_started(&self, _chat: &str) {}
    /// Whether the bot's tool policy turns the whole family off. Asked with the state held.
    fn family_off(&self, _state: &State, _bot: &str, _family: &str) -> bool {
        false
    }
}

// ── outside agents ──────────────────────────────────────────────────────────────────────────────

/// An outside agent a bot may write to.
#[derive(Clone, Debug, PartialEq)]
pub struct Principal {
    pub id: String,
    pub name: String,
}

/// The Inbox of outside agents, as teamwork uses it.
///
/// Who asks has the state. What needs it to answer is given it: asking for it a second time ends the turn.
pub trait Outside: Send + Sync {
    fn enabled(&self) -> bool {
        false
    }
    fn principals(&self) -> Vec<Principal> {
        Vec::new()
    }
    /// Whether a bot may send this agent a request from this chat.
    fn can_request(&self, _state: &State, _principal: &str, _bot: &str, _chat: &str) -> bool {
        false
    }
    /// Sends the request and gives its receipt (`{ requestId, ... }`).
    fn send(&self, _state: &State, _principal: &str, _bot: &str, _origin: Value, _text: &str, _idempotency_key: &str) -> Result<Value> {
        Err(Error::new("Choose one external teammate who can answer in this chat."))
    }
    /// Whether the bot may be delegated to in a turn that runs for an outside agent, and the
    /// provenance that carries on to the child. Nothing when it may not.
    fn delegate(&self, _state: &State, _turn: &Arc<Turn>, _bot: &str) -> Result<Value> {
        Err(Error::new("This request can't delegate."))
    }
}

// ── the Task Board and what the app shows ───────────────────────────────────────────────────────

/// A task the Board knows, as `{ id, runId, projectId, ... }` JSON.
pub trait Board: Send + Sync {
    /// The rows of the MCP apps' own tasks, in the shape of a child-work row.
    fn mcp_rows(&self, _ws: &Workspace, _state: &State) -> Vec<Value> {
        Vec::new()
    }
    /// One of them in full; nothing when the id isn't one. Asked while the state is free.
    fn mcp_detail(&self, _ws: &Arc<Workspace>, _chat: &str, _id: &str) -> Option<Value> {
        None
    }
    /// Delivers a finished MCP task to the chat's bot. True when it did.
    fn mcp_deliver(&self, _ws: &Arc<Workspace>, _chat: &str) -> bool {
        false
    }
    /// Whether the task's pipeline is starting its turn.
    fn is_starting(&self, _task: &str) -> bool {
        false
    }
    /// The chat of a task that has a turn on now, and the turn.
    fn active_task_chat(&self, _ws: &Arc<Workspace>, _state: &State, _task: &Value) -> Option<Arc<Turn>> {
        None
    }
    /// Whether this actor may interject in the task.
    fn can_interject(&self, _state: &State, _actor: &Value, _task: &Value) -> bool {
        false
    }
    /// The Epic a task belongs to, or the task itself when it is one.
    fn ancestor_epic(&self, _state: &State, _task: &Value) -> Option<Value> {
        None
    }
    /// Whether the turn can take a live update now.
    fn can_steer(&self, _turn: &Arc<Turn>) -> bool {
        false
    }
}

/// How a live update reaches a turn under way.
pub struct LiveUpdate {
    pub chat: String,
    pub text: String,
    pub expected: Arc<Turn>,
    /// Asked again right before it is admitted.
    pub allowed: Arc<dyn Fn() -> bool + Send + Sync>,
    pub from: Value,
    /// The task id for a board update. The engine checks it again before steering.
    pub board: Option<String>,
}

pub trait Steering: Send + Sync {
    /// Adds the update to the turn. `{ steered, reason? }`, with reason "error", "rejected" or "gone".
    fn steer(&self, _ws: &Arc<Workspace>, _update: LiveUpdate) -> BoxFuture<Value> {
        Box::pin(async { json!({"steered": false, "reason": "gone"}) })
    }
}

/// What happens when the response to a tool call has gone out.
pub trait Delivery: Send + Sync {
    /// Runs `then` once the response to this call has been written: at once when there is none to
    /// wait for. A closed connection leaves the result with the chat for later.
    fn after_response(&self, _call: &str, then: Box<dyn FnOnce() + Send>) {
        then();
    }
}

// ── computers ───────────────────────────────────────────────────────────────────────────────────

pub trait Computer: Send + Sync {
    /// Gives the computer-control tools of the session the tools of a turn, and takes tools out of
    /// them, as the node tools of teamwork are.
    fn wrap_tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, tools: Vec<Tool>, _catalog: bool) -> Vec<Tool> {
        tools
    }
    /// The description and parameters of `node_computer_sequence`. Without them the tool is left out.
    fn sequence(&self) -> Option<(String, Value)> {
        None
    }
    /// Whether the settings use a model for computer tasks, so the plain computer tools refuse.
    fn uses_model(&self, _state: &State) -> bool {
        false
    }
    /// Whether the settings choose realtime computer use.
    fn realtime(&self, _state: &State) -> bool {
        false
    }
    /// The oldest version of `computer.step` that takes every step of a `node_computer_sequence`.
    fn step_version(&self, _args: &Value) -> i64 {
        1
    }
    /// Checks the steps of a `node_computer_sequence` and takes them in order with `step`.
    fn run_sequence(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _args: Value, _step: NodeStep) -> BoxFuture<Result<Value>> {
        Box::pin(async { Err(Error::new("That tool isn't available.")) })
    }
}

/// What holds a step a computer task takes on one of the owner's other computers.
pub struct NodeControl {
    /// What the computer said of itself when the task began: it stays that computer.
    pub peer: Value,
    /// Ends the step.
    pub cancel: CancellationToken,
}

/// Runs one step of a sequence on the other computer and gives what it answered.
pub type NodeStep = Box<dyn FnMut(Value) -> BoxFuture<Result<Value>> + Send>;

// ── everything together ─────────────────────────────────────────────────────────────────────────

/// The parts around teamwork. Every part but the engine can be left as it is.
#[derive(Clone)]
pub struct Ports {
    pub engine: Arc<dyn ChildEngine>,
    pub router: Arc<dyn Router>,
    pub rules: Arc<dyn Rules>,
    pub hooks: Arc<dyn Hooks>,
    pub outside: Arc<dyn Outside>,
    pub board: Arc<dyn Board>,
    pub steering: Arc<dyn Steering>,
    pub delivery: Arc<dyn Delivery>,
    pub computer: Arc<dyn Computer>,
    pub peers: Arc<dyn crate::peers::Peers>,
    pub scrub: Scrub,
    /// What the system said when a helper could not do its work, made fit for the bot that asked: secrets and this computer's
    /// folders taken out. Left as it is, the bot is told no more than the person.
    pub explain: Scrub,
}

struct Nothing;
impl Router for Nothing {}
impl Rules for Nothing {}
impl Hooks for Nothing {}
impl Outside for Nothing {}
impl Board for Nothing {}
impl Steering for Nothing {}
impl Delivery for Nothing {}
impl Computer for Nothing {}

impl Default for Ports {
    fn default() -> Self {
        let nothing = Arc::new(Nothing);
        Self {
            engine: Arc::new(NoEngine),
            router: nothing.clone(),
            rules: nothing.clone(),
            hooks: nothing.clone(),
            outside: nothing.clone(),
            board: nothing.clone(),
            steering: nothing.clone(),
            delivery: nothing.clone(),
            computer: nothing,
            peers: Arc::new(crate::peers::NoPeers),
            scrub: Arc::new(str::to_owned),
            explain: Arc::new(|_| String::new()),
        }
    }
}

/// The text of a refusal that ends a turn's tool call because the turn is over.
pub const NOT_ACTIVE: &str = "This turn is no longer active";

/// A chat the way a child sees it.
pub fn view_of(map: Map) -> Chat {
    <Chat as bk_state::Doc>::from_map(map)
}
