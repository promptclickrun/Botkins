//! What the parts of the host ask of each other.
//!
//! A turn touches dozens of features: it resolves mentions, wakes tasks, names the chat, asks the
//! router. Each of those is a trait here, whose methods have an answer for a host without that
//! feature. A feature is a crate that implements its trait and puts itself in when the host starts;
//! whoever needs it calls `ws.projects()` or `ws.inbox()` without knowing which crate answers.
//!
//! Two kinds of method:
//! - with `state`: called while the state is held. It must not ask the workspace for the state
//!   again, wait, or tell an event. Work for later goes in a task it spawns.
//! - with `ws` alone: called while nothing is held.
//!
//! What every feature hears of (a chat or a bot goes away, the host starts) is [`Feature`].

use std::{
    path::PathBuf,
    sync::{Arc, OnceLock},
    time::Duration,
};

use bk_base::{Error, Map, Result, Value, json};
use bk_state::{Bot, Chat, Run, State};
use tokio::sync::watch;
use tokio_util::sync::CancellationToken;

use crate::{
    Workspace,
    registry::{BoxFuture, Prompting},
    tools::Tool,
    turns::Turn,
};

/// The answer of a feature that isn't there.
pub struct Absent;

/// What every feature hears of. All of it is optional.
pub trait Feature: Send + Sync {
    /// The state was opened. Brings what an earlier version kept up to date, before anything reads it.
    fn migrate(&self, _state: &mut State) {}
    /// Everything is registered and the host starts working.
    fn start(&self, _ws: &Arc<Workspace>) {}
    /// These chats are about to be taken out of the state.
    fn chats_go(&self, _ws: &Arc<Workspace>, _state: &mut State, _chats: &[String]) {}
    /// Forget the grants of this chat, or all grants, under the same state hold as chat approvals.
    fn approvals_cleared(&self, _state: &mut State, _chat: Option<&str>) {}
    /// This bot is about to be taken out of the state. Its chats are told apart.
    fn bot_goes(&self, _ws: &Arc<Workspace>, _state: &mut State, _bot: &str) {}
    /// Something a bot may use changed (its access, a switch, a tool policy).
    fn access_changed(&self, _ws: &Arc<Workspace>) {}
    /// Texts that must never be shown or kept: saved secrets a turn could read back.
    fn secrets(&self) -> Vec<String> {
        Vec::new()
    }
    /// The host stops. What it is doing has a few seconds to end.
    fn stop(&self, _ws: &Arc<Workspace>) -> BoxFuture<()> {
        Box::pin(async {})
    }
}

macro_rules! features {
    ($($(#[$about:meta])* $name:ident / $put:ident: $trait:ident;)*) => {
        /// The features by what they do.
        #[derive(Default)]
        pub(crate) struct Features {
            every: parking_lot::RwLock<Vec<Arc<dyn Feature>>>,
            $($name: OnceLock<Arc<dyn $trait>>,)*
        }

        impl Workspace {
            /// The features that nobody put in: what needs one of them is refused, or answers as
            /// if there were none. The host of the app has every one, and doesn't start otherwise.
            pub fn missing_features(&self) -> Vec<&'static str> {
                let mut missing = Vec::new();
                $(if self.features.$name.get().is_none() {
                    missing.push(stringify!($name));
                })*
                missing
            }

            $(
                $(#[$about])*
                pub fn $name(&self) -> &dyn $trait {
                    match self.features.$name.get() {
                        Some(feature) => &**feature,
                        None => &Absent,
                    }
                }

                /// Puts the feature in. Once, when the host starts.
                pub fn $put(&self, feature: Arc<dyn $trait>) {
                    if self.features.$name.set(feature).is_err() {
                        tracing::error!(feature = stringify!($name), "put in twice");
                    }
                }
            )*
        }
        $(impl $trait for Absent {})*
    };
}

impl Workspace {
    /// Adds a feature that hears what every feature hears of.
    pub fn add_feature(&self, feature: Arc<dyn Feature>) {
        self.features.every.write().push(feature);
    }

    /// Every feature, in the order they were added.
    pub fn every_feature(&self) -> Vec<Arc<dyn Feature>> {
        self.features.every.read().clone()
    }
}

features! {
    /// Sends, stops and asks the bots.
    engine / put_engine: Engine;
    /// Chats that people outside reach through Slack, Discord, iMessage and the like.
    channels / put_channels: Channels;
    /// Requests from agents outside.
    inbox / put_inbox: Inbox;
    /// Chats another of the owner's computers works in here.
    dispatches / put_dispatches: Dispatches;
    /// Private values the person types in for a bot.
    secure_inputs / put_secure_inputs: SecureInputs;
    /// Payments a bot asks for.
    payments / put_payments: Payments;
    /// Who a bot may write to by mail or iMessage without being asked each time.
    recipients / put_recipients: Recipients;
    /// The place secrets are kept.
    vault / put_vault: Vault;
    /// Who answers in a project, and its jobs in worktrees of their own.
    projects / put_projects: Projects;
    /// The records a message can name with "#" and "@".
    mentions / put_mentions: Mentions;
    /// Work that starts by the clock.
    routines / put_routines: Routines;
    /// The Task Board.
    tasks / put_tasks: Tasks;
    /// Teammates, subagents and other work a turn started.
    children / put_children: Children;
    /// Bots that ask each other, and outside agents a person writes to.
    teammates / put_teammates: Teammates;
    /// The names chats are given from what is said in them.
    titles / put_titles: Titles;
    /// What bots learn from how they are used.
    learning / put_learning: Learning;
    /// The browser's working tab, with a checkout that waits for the person.
    checkouts / put_checkouts: Checkouts;
    /// Installed plugins and their hooks.
    plugins / put_plugins: Plugins;
    /// Checks that a bot makes for the person on its own.
    proactive / put_proactive: Proactive;
    /// The MCP servers a bot has.
    servers / put_servers: Servers;
    /// The skills a bot has.
    skills / put_skills: Skills;
    /// Commands that run a script of the person's.
    scripts / put_scripts: Scripts;
    /// Which tools a bot has, and which of them it is told of from the start.
    policy / put_policy: Policy;
    /// The router, which picks a model for each turn.
    router / put_router: Router;
    /// Files that turns make and mention.
    artifacts / put_artifacts: Artifacts;
    /// Cards and small apps that a turn puts in the chat.
    surfaces / put_surfaces: Surfaces;
    /// Widgets that keep themselves up to date.
    widgets / put_widgets: Widgets;
    /// Rules for which model delegated work runs on.
    orchestration / put_orchestration: Orchestration;
    /// Another computer or container that commands run on.
    compute / put_compute: Compute;
    /// What a bot knows of the person: its profile files, its memory, the people around them.
    personal / put_personal: Personal;
    /// The sign-ins of command-line tools that a member of the team has for themself.
    homes / put_homes: Homes;
    /// The person's model plans: how much of each is used.
    plans / put_plans: Plans;
    /// The library of cards a bot can make from a recipe.
    recipes / put_recipes: Recipes;
    /// Answers for people whose chats are kept apart from the computer.
    isolation / put_isolation: Isolation;
    /// The people without Botkins who are in a channel by a link.
    guests / put_guests: Guests;
}

/// A guest's message in a channel (desktop/desktop/guests.mjs). It is answered without a session: with none of this, nobody answers.
pub trait Guests: Send + Sync {
    /// Who answers it, of the bots the channel would ask (their ids, in order). Nobody once the link has ended.
    fn speakers(&self, _ws: &Workspace, _chat: &str, _order: Vec<String>, _prompt: &str, _from: &Map) -> Vec<String> {
        Vec::new()
    }
    /// One bot's answer to it, in the running turn.
    fn reply(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _bot: &str) -> BoxFuture<Result<String>> {
        Box::pin(async { Err(crate::unavailable("Guest links")) })
    }
}

/// A message that was sent, or waits.
#[derive(Clone, Debug, Default)]
pub struct Sent {
    /// The turn it started. Nothing when it waits, or was a command without a turn.
    pub run: Option<String>,
    pub queued: bool,
    /// How the turn, or the command, ended. A turn that failed says so in its run: only a command
    /// that couldn't be done ends with an error here.
    pub over: Option<watch::Receiver<Option<Result<()>>>>,
}

impl Sent {
    /// Waits for the turn or the command to end.
    pub async fn finished(self) -> Result<()> {
        let Some(mut over) = self.over else { return Ok(()) };
        match over.wait_for(Option::is_some).await {
            Ok(ended) => ended.clone().unwrap_or(Ok(())),
            Err(_) => Ok(()),
        }
    }
}

/// One question to a model, in a session of its own that is thrown away afterwards.
#[derive(Clone, Default)]
pub struct Ask {
    /// What it is for: the start of the session's id ("summary", "upkeep").
    pub purpose: &'static str,
    /// The model, as the settings hold a choice.
    pub model: Value,
    pub instructions: String,
    pub context: String,
    pub prompt: String,
    pub attachments: Vec<Value>,
    /// The folder it works in, an empty one when there is none.
    pub folder: Option<PathBuf>,
    pub tools: Vec<Tool>,
    /// The turn its tools run in and its requests are asked for.
    pub turn: Option<Arc<Turn>>,
    pub timeout: Option<Duration>,
    pub cancel: CancellationToken,
    /// More of what a session is opened with (`skills`, `mcpServers`, `approval`).
    pub session: Map,
    /// Told as the question goes out and as its requests are counted, for a caller that records them
    /// even when no answer comes back.
    pub heard: Option<Arc<dyn Heard>>,
}

/// Follows one [`Ask`] while it is answered.
pub trait Heard: Send + Sync {
    /// The prompt is about to go to the model: from here on it may cost.
    fn sending(&self) {}
    /// What one request used (`assistant.usage`), as the harness tells it, and the subagent that made it.
    fn usage(&self, _data: &Value, _agent: Option<&str>) {}
}

/// The model a choice runs on when it is asked (`runnerFor`).
#[derive(Clone, Debug, Default)]
pub struct Served {
    /// The choice as it runs: the router's pick for a router choice, with its provider.
    pub choice: Value,
    /// The harness that runs it.
    pub harness: Option<String>,
}

/// What a model answered an [`Ask`].
#[derive(Clone, Debug, Default)]
pub struct Reply {
    pub text: String,
    /// What each request used, as a run records it.
    pub usage: Vec<Value>,
}

const NO_TURNS: &str = "This host can't run a bot's turn.";

/// Gives a display that a turn controls the person's words. Whether it took them.
pub type Corrects = Arc<dyn Fn(String) -> BoxFuture<Result<bool>> + Send + Sync>;

/// The turn engine. `options` of a message are the ones the apps send with it (`attachments`,
/// `quote`, `author`, `from`, `taskId` and so on).
pub trait Engine: Send + Sync {
    /// Sends a message, or lets it wait while the chat works.
    fn submit(&self, _ws: &Arc<Workspace>, _chat: &str, _text: &str, _options: Map) -> Result<Sent> {
        Err(Error::new(NO_TURNS))
    }
    /// [`Self::submit`] of a channel's message that came from the person's own account: the turn has
    /// their approval level. Only the channels say so, once they know who wrote; no options can.
    fn submit_from_owner(&self, ws: &Arc<Workspace>, chat: &str, text: &str, options: Map) -> Result<Sent> {
        self.submit(ws, chat, text, options)
    }
    /// Sends a message now. Refuses when the chat works.
    fn send(&self, _ws: &Arc<Workspace>, _chat: &str, _text: &str, _options: Map) -> Result<Sent> {
        Err(Error::new(NO_TURNS))
    }
    /// Starts a turn that no message is shown for: the bot is told something (a reaction, what a
    /// teammate found). It stays hidden until the bot really replies.
    fn tell(&self, _ws: &Arc<Workspace>, _chat: &str, _prompt: &str, _options: Map) -> Result<Sent> {
        Err(Error::new(NO_TURNS))
    }
    /// [`Self::tell`], where `take` claims what the bot is told of, in the change that admits the turn: when it
    /// says no, no turn begins.
    fn tell_if(&self, _ws: &Arc<Workspace>, _chat: &str, _prompt: &str, _options: Map, _take: &mut dyn FnMut(&mut State) -> bool) -> Result<Sent> {
        Err(Error::new(NO_TURNS))
    }
    /// The answer to a question that outlived its turn: the person's next message, which quotes it.
    fn answer_detached(&self, _ws: &Arc<Workspace>, _view: &Value, _text: &str, _person: &str) -> Result<()> {
        Err(Error::new(NO_TURNS))
    }
    /// Sends the next waiting message of a chat, when it is free.
    fn drain(&self, _ws: &Arc<Workspace>, _chat: &str) {}
    /// Stops what a chat works on.
    fn stop(&self, _ws: &Arc<Workspace>, _chat: &str, _options: Map) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Adds an update to the reply a chat is writing: `{ steered, reason? }`.
    fn steer_update(&self, _ws: &Arc<Workspace>, _chat: &str, _text: &str, _options: Map) -> BoxFuture<Value> {
        Box::pin(async { json!({"steered": false, "reason": "not_steerable"}) })
    }
    /// [`Engine::steer_update`], when `allowed` still says yes right before the update goes to the
    /// model: it can wait behind another one.
    fn steer_update_if(
        &self,
        _ws: &Arc<Workspace>,
        _chat: &str,
        _text: &str,
        _options: Map,
        _allowed: Arc<dyn Fn() -> bool + Send + Sync>,
    ) -> BoxFuture<Value> {
        Box::pin(async { json!({"steered": false, "reason": "not_steerable"}) })
    }
    /// What the person says goes straight to the display this turn controls from now on, also while its model waits for the
    /// tool; `None` when the turn lets go of the display.
    fn corrects_display(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _how: Option<Corrects>) {}
    fn is_compacting(&self, _chat: &str) -> bool {
        false
    }
    /// Prepare a new project folder without opening a conversation or starting its tools.
    fn prepare_project(&self, _ws: &Arc<Workspace>, _chat: &str) {}
    /// The model a chat answers with now.
    fn effective_model(&self, _ws: &Workspace, _state: &State, _chat: &Chat) -> Value {
        Value::Null
    }
    /// Whether a quota or a sign-out keeps `{ provider, model }` from being asked for now.
    fn on_hold(&self, _choice: &Value) -> bool {
        false
    }
    /// Every model that can be chosen.
    fn models(&self, _ws: &Arc<Workspace>, _options: Map) -> BoxFuture<Result<Vec<Value>>> {
        Box::pin(async { Ok(Vec::new()) })
    }
    /// Asks a model one thing.
    fn ask(&self, _ws: &Arc<Workspace>, _ask: Ask) -> BoxFuture<Result<Reply>> {
        Box::pin(async { Err(Error::new(NO_TURNS)) })
    }
    /// What a model choice runs on. Fails where no session could be opened for it: a router with no
    /// models, a provider that is switched off.
    fn served(&self, _ws: &Arc<Workspace>, choice: Value) -> BoxFuture<Result<Served>> {
        Box::pin(async move { Ok(Served { choice, harness: None }) })
    }
}

/// Outside channels.
pub trait Channels: Send + Sync {
    /// "restricted" or "standard".
    fn tool_profile(&self, _chat: &Chat) -> &'static str {
        "restricted"
    }
    /// The person's own accounts on the chat's channel, when they entered some: a session that began
    /// with other ones reads the channel text again.
    fn owner_mark(&self, _chat: &Chat) -> Option<String> {
        None
    }
    /// The channel's own answer to a permission request, when it has one: `{ allow, message? }`.
    fn permission(&self, _chat: &Chat, _request: &Value) -> Option<Value> {
        None
    }
    /// A reply without what must not leave this computer.
    fn scrub(&self, text: &str) -> String {
        text.to_owned()
    }
    /// The bot wrote an update on the way: a channel that shows those sends it.
    fn interim(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) {}
}

/// The Inbox of outside agents.
pub trait Inbox: Send + Sync {
    /// Refuses when the request a turn works on is no longer there. Who asks has the state, and mostly holds it already.
    fn validate(&self, _state: &State, _turn: &Turn) -> Result<()> {
        Ok(())
    }
    /// The person chose an answer to a question an outside agent asked.
    fn answer_decision(&self, _ws: &Arc<Workspace>, _request: &Value, _answer: &Value) -> Result<()> {
        Err(Error::new("This request has already closed."))
    }
    /// Looks again for work that waits.
    fn recover(&self, _ws: &Arc<Workspace>) {}
    /// What waits for the person in the cards of a chat: `[{ key, kind, at, time, … }]`, `at` the
    /// message.
    fn waiting_in(&self, _state: &State, _chat: &Chat) -> Vec<Value> {
        Vec::new()
    }
    /// The message of a turn that a restart cut off, when its request is still there.
    fn resume_message(&self, _state: &State, _run: &Run, _chat: &Chat) -> Option<bk_state::Message> {
        None
    }
    /// What a bot is told of the request its turn works on: `wakes` when the turn has no message
    /// of its own in the chat. Refuses when the request is gone.
    fn request(&self, _state: &State, _turn: &Turn, _wakes: bool) -> Result<String> {
        Err(Error::new("This request has already closed."))
    }
}

/// Work that another computer of the owner's sent here.
pub trait Dispatches: Send + Sync {
    /// Stops the work of a chat, when it is such a chat.
    fn stop(&self, _ws: &Arc<Workspace>, _chat: &str) {}
}

/// Values typed in private.
pub trait SecureInputs: Send + Sync {
    /// Ends every private entry of a chat, or of all chats.
    fn cancel(&self, _ws: &Arc<Workspace>, _chat: Option<&str>) {}
    /// Checks what was typed in against the card, and gives it as the waiting tool takes it.
    fn answer(&self, _view: &Value, _answer: &Value) -> Result<Value> {
        Err(Error::new("This private request can't be answered on this host."))
    }
}

pub trait Payments: Send + Sync {
    fn cancel(&self, _ws: &Arc<Workspace>, _chat: Option<&str>) {}
    /// Lets go of what is open with a merchant whose saved key was removed.
    fn disconnect_acp(&self, _host: &str) {}
}

/// A one-use decision for a native send. Only the decision is serializable.
/// The check stays local to the approving turn and runs again at dispatch.
#[derive(Clone)]
pub struct SendConsent {
    pub decision: Value,
    pub current: Arc<dyn Fn() -> bool + Send + Sync>,
}

/// Standing permission to write to somebody.
pub trait Recipients: Send + Sync {
    /// Decides a request to send a mail or a message, when it is one: `{ allow, ... }`.
    fn decide(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _request: &Value) -> Option<BoxFuture<Result<Value>>> {
        None
    }

    /// Decides an email a connected service would send, by its recipients. `send` holds `connector`, `args`, `account`,
    /// `title`, `label`, `preview`, `allowAngleBracket` and, for a message the host reads out in full, `detail`. Nothing
    /// when this host keeps no rules for recipients: the ordinary approval applies.
    fn decide_connector(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _send: &Value) -> Option<BoxFuture<Result<Value>>> {
        None
    }

    /// Why a send that was decided may no longer go, asked right before it does: "Approve all" switched off, or, with
    /// `recheckGrants`, a standing approval taken back.
    fn connector_refusal(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _send: &Value, _decision: &Value) -> Option<String> {
        None
    }
}

pub trait Vault: Send + Sync {
    /// Whether secrets can't be opened now.
    fn is_locked(&self) -> bool {
        true
    }
    fn get(&self, _id: &str) -> Option<String> {
        None
    }
    /// Keeps a secret under this id. `about` is `{ owner, kind, label }`.
    fn put(&self, _id: &str, _secret: &str, _about: Map) -> Result<()> {
        Err(Error::new("Secrets can't be kept on this host."))
    }
    fn remove(&self, _id: &str) {}
    /// Removes every entry of `owner` that `keep` (a set of references) doesn't name.
    fn prune(&self, _owner: &str, _keep: &std::collections::HashSet<String>) {}
}

/// What a message's mentions stand for.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Mentioned {
    /// The mentions that were found, as they are kept on the message.
    pub list: Vec<Value>,
    /// What the model is told of them, after the message's text.
    pub context: String,
}

pub trait Projects: Send + Sync {
    /// The name of the channel this bot leads, when it has other bots: the Lead is replaced by choice first.
    fn leads_channel(&self, _state: &State, _bot: &str) -> Option<String> {
        None
    }
    /// The bot that leads a project, when it has one that can work.
    fn coordinator(&self, _state: &State, _project: &Value) -> Option<String> {
        None
    }
    /// Whether a message to nobody in particular goes to a specialist the project's model picks.
    fn wants_route(&self, _state: &State, _team: &Value, _project: &Value, _prompt: &str, _author: Option<&Map>) -> bool {
        false
    }
    /// Whether a job of this chat sets up, brings in or removes its worktree now.
    fn is_busy(&self, _chat: &str) -> bool {
        false
    }
    /// Picks who answers a message to nobody in particular, before its turn does anything.
    fn route(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _prompt: &str) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// What the bot that leads a project is told at the start of a conversation in its chat.
    fn instructions(&self, _state: &State, _bot: &Bot, _chat: &Chat) -> String {
        String::new()
    }
    /// The model the bot that leads a project answers with there, when the project names one.
    /// `inherited` is the one it has in that chat.
    fn model_for(&self, _state: &State, _project: Option<&Value>, _bot: &str, _inherited: Option<&Value>) -> Option<Value> {
        None
    }
    /// Whether what the bot was woken for is still there, and all of it from the same agent.
    fn matches_wake(&self, _state: &State, _chat: &Chat, _bot: &str, _origin: Option<&Map>) -> bool {
        false
    }
    /// What a woken bot is told after the messages it hasn't read.
    fn wake_note(&self) -> &'static str {
        ""
    }
}

pub trait Mentions: Send + Sync {
    /// Finds what the mentions name, or refuses the one that isn't there any more.
    fn resolve(&self, _ws: &Workspace, _state: &State, _chat: &Chat, _mentions: &Value, _author: Option<&Map>) -> Result<Mentioned> {
        Ok(Mentioned::default())
    }
}

pub trait Routines: Send + Sync {
    /// What the bot is told of where a routine's result goes.
    fn destination_note(&self, _ws: &Workspace, _state: &State, _chat: &Chat, _schedule: &Value) -> String {
        String::new()
    }
    /// Runs the routine of a chat now.
    fn run(&self, _ws: &Arc<Workspace>, _chat: &str) -> Result<Sent> {
        Err(Error::new("Unknown schedule"))
    }
    /// The turn of a panel's own chat ended: `{ time, runId, status, detail }`.
    fn panel_checked(&self, _state: &mut State, _panel: &str, _about: &Value) {}
}

pub trait Tasks: Send + Sync {
    /// A person went on with a task in its chat, or a turn for it began.
    fn turn_started(&self, _ws: &Arc<Workspace>, _state: &mut State, _chat: &str, _run: &str, _prompt: &str) {}
    /// Whether the chat's bot still has to look at this task.
    fn needs_review(&self, _state: &State, _task: &str, _chat: &Chat) -> bool {
        false
    }
    fn review_started(&self, _ws: &Arc<Workspace>, _task: &str, _chat: &str) {}
    /// A turn can take messages now: updates that waited for that are added.
    fn steerable(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) {}
    /// The model or the router's policy a task's turns run with, as options of a message.
    fn dispatch_options(&self, _state: &State, _task: &Value) -> Map {
        Map::new()
    }
    /// An update to a task as the bot reads it, or nothing when the task is gone.
    fn live_update(&self, _state: &mut State, _task: &str, _text: &str, _from: Option<&Map>) -> Option<String> {
        None
    }
    /// The bot read the update: the task's history says so.
    fn live_updated(&self, _state: &mut State, _task: &str, _text: &str, _from: Option<&Map>) {}
    /// Stops the work an outside agent asked this chat for: the one request, or whichever there is.
    /// False when there is none.
    fn stop_external(&self, _ws: &Arc<Workspace>, _chat: &str, _request: &Value) -> bool {
        false
    }
    /// The chats that work on a request of an outside agent now, each with the request's id.
    fn external_requests(&self, _state: &State) -> Vec<(String, String)> {
        Vec::new()
    }
    /// Stops a task that a bot of this chat handed on, by the id of its card. False when there is
    /// none.
    fn stop_handed(&self, _ws: &Arc<Workspace>, _chat: &str, _id: &str) -> Result<bool> {
        Ok(false)
    }
}

pub trait Children: Send + Sync {
    /// Tells a chat's bot what its helpers found, when it hasn't heard yet. The chat is free.
    fn deliver(&self, _ws: &Arc<Workspace>, _chat: &str) {}
    /// Ends the waits of a turn for its helpers: somebody added a message it should read.
    fn yield_waits(&self, _turn: &Arc<Turn>) {}
    /// Stops one, by its id. False when there is none.
    fn stop(&self, _ws: &Arc<Workspace>, _chat: &str, _id: &str) -> bool {
        false
    }
    /// Whether one still works.
    fn is_live(&self, _id: &str) -> bool {
        false
    }
    /// A background turn with no row of its own (upkeep's) is work that goes on, for as long as
    /// what is given back is held: what its tools look at, and nothing it asked stays open after.
    fn background(&self, _ws: &Arc<Workspace>, _chat: &str, _turn: &Arc<Turn>) -> Option<Box<dyn Send + Sync>> {
        None
    }
    /// Whether one that this run started still works, or has something to tell the chat's bot.
    fn has_pending(&self, _state: &State, _chat: &str, _run: &str) -> bool {
        false
    }
    /// A turn is over. What it waited for goes on without it, what only it could use ends.
    fn turn_over(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) {}
    /// The person stopped the turn: everything it started stops too.
    fn stop_all(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) {}
}

pub trait Teammates: Send + Sync {
    /// Display metadata for the actual, still-authorized owner of a worker card.
    /// None for ordinary turns. Reject stale worker turns before sharing or answering.
    fn request_worker(&self, _ws: &Workspace, _state: &State, _turn: &Arc<Turn>) -> Result<Option<Value>> {
        Ok(None)
    }

    /// Recheck the named helper and caller of a saved result, including after a restart.
    fn allows_delegated_result(&self, _ws: &Workspace, _state: &State, _turn: &Arc<Turn>, _run: &Run) -> bool {
        false
    }

    /// Whether the text is written to an outside agent by name.
    fn is_external_address(&self, _ws: &Workspace, _state: &State, _chat: &Chat, _text: &str, _options: &Map) -> bool {
        false
    }
    /// Sends it there. Gives the run that stands for it in the chat.
    fn send_external(&self, _ws: &Arc<Workspace>, _state: &mut State, _chat: &str, _bots: &[String], _text: &str) -> Result<Run> {
        Err(Error::new("Choose one external teammate who can answer in this chat."))
    }
}

pub trait Titles: Send + Sync {
    /// The first message of a chat was sent.
    fn started(&self, _ws: &Arc<Workspace>, _chat: &str) {}
}

pub trait Learning: Send + Sync {
    /// A mark for a message that waits, when it may be learned from. It is given back to
    /// [`Learning::admit`] when the message is sent.
    fn mark(&self, _state: &State, _chat: &Chat, _options: &Map) -> Option<Value> {
        None
    }
    /// A turn of the owner's own began that may be learned from. `mark` is the waiting message's.
    fn admit(&self, _state: &State, _chat: &Chat, _run: &str, _mark: Option<&Value>) {}
    /// Something else was said in the turn: it is not learned from.
    fn exclude(&self, _run: &str) {}
}

pub trait Checkouts: Send + Sync {
    /// The offer to pay that a new instruction of the person's would answer.
    fn offer_for(&self, _state: &State, _chat: &Chat, _options: &Map) -> Option<String> {
        None
    }
    /// The person said something else: the offer is taken back.
    fn withdraw(&self, _ws: &Arc<Workspace>, _chat: &str, _offer: &str) {}
}

/// What installed plugins and the person's own hooks give a session.
#[derive(Clone, Debug, Default)]
pub struct PluginSession {
    /// Folders Botkins wrote from them for the session.
    pub directories: Vec<String>,
    /// Their MCP servers, for [`Servers::for_turn`].
    pub servers: Map,
    /// Their commands, as a session's spec has them.
    pub commands: Vec<Value>,
    /// The hooks there are, by name ("onPreToolUse").
    pub hooks: Vec<String>,
    /// Changes when a plugin or a hook does.
    pub revision: String,
}

pub trait Plugins: Send + Sync {
    /// A new turn begins, for the counts that end with a turn.
    fn turn_started(&self, _chat: &str) {}
    /// What a session of this turn gets. `full` when the turn may use plugins at all.
    fn session(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _bot: &str, _full: bool) -> BoxFuture<Result<PluginSession>> {
        Box::pin(async { Ok(PluginSession::default()) })
    }
    /// The hooks that the message with this token came from: they don't run in the turn it starts.
    fn hook_chain(&self, _token: &str) -> Option<Vec<String>> {
        None
    }
    /// Whether the turn's plugins may still run.
    fn allowed(&self, _turn: &Arc<Turn>) -> bool {
        true
    }
    /// The saved sign-in tokens of a bot's plugin server, by its name and URL: for redaction only,
    /// never handed to the server or a model.
    fn saved_tokens(&self, _bot: &str, _name: &str, _url: &str) -> Vec<String> {
        Vec::new()
    }
    /// The prompt that a plugin's command stands for, with what was typed after it.
    fn expand_command(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _name: &str, _args: &str) -> Result<String> {
        Err(Error::new("This plugin command isn't available in this turn."))
    }
    /// Runs a hook of the turn. Gives what it answered, or null.
    fn hook(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _name: &str, _input: Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }
}

/// Counts what the browser and computer drivers do, and remembers the shape of forms that went well
/// (`desktop/desktop/automation-metrics.mjs`). A host without the feature counts nothing.
pub trait Automation: Send + Sync {
    /// One driver call of a bot in a chat (`who` is its `botId` and `chatId`): what it answered, `None` when it failed, after `ms`.
    fn called(&self, driver: &str, name: &str, args: &Value, answer: Option<&Value>, ms: u64, who: &Value);
    /// Reads the fields of the page a browser call answered with, and adds `formBindings` to the answer when the same site
    /// had a form of this shape that went well. Gives the answer back.
    fn observed(self: Arc<Self>, name: String, args: Value, answer: Value, who: Value) -> BoxFuture<Value>;
    /// The host paused a driver for the person to take over.
    fn paused(&self, reason: &str);
}

pub trait Proactive: Send + Sync {
    /// Whether this is the chat of a check that is still set up.
    fn owns(&self, _state: &State, _chat: &Chat) -> bool {
        false
    }
    /// Runs a check's turn, which is made of several questions to the model and a decision of the
    /// host's. `ask` sends one and gives the reply. Gives the text to post, or nothing to stay
    /// silent.
    fn check(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _ask: AskSession) -> BoxFuture<Result<Option<String>>> {
        Box::pin(async { Ok(None) })
    }
    /// What the session of a check is told: it is a session of its own, thrown away after it.
    /// `window` is the model's context window.
    fn briefing(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _window: Option<f64>) -> Option<Briefing> {
        None
    }
}

/// What a session of its own is told, for a turn that is no part of a conversation.
#[derive(Clone, Debug, Default)]
pub struct Briefing {
    pub instructions: String,
    pub context: String,
}

/// Sends a prompt to the turn's own session and gives its reply.
pub type AskSession = Arc<dyn Fn(String) -> BoxFuture<Result<String>> + Send + Sync>;

/// What a turn gets of the MCP servers its bot has.
#[derive(Clone, Default)]
pub struct ServersReady {
    /// The tools of the servers Botkins itself runs.
    pub tools: Vec<Tool>,
    /// The servers the harness connects to, as a session's spec has them.
    pub direct: Map,
    /// The names of the servers Botkins runs for the turn.
    pub routed: Vec<String>,
    /// Servers whose tools are listed from the start, and those found on demand.
    pub always: Vec<String>,
    pub deferred: Vec<String>,
    /// Servers that could not be set up.
    pub unavailable: Vec<String>,
}

pub trait Servers: Send + Sync {
    /// Changes when a connection, installation or account must be forgotten.
    fn catalog_generation(&self) -> u64 {
        0
    }

    /// Gets a turn's servers ready. `routes` names the servers the session began with as Botkins'
    /// own ("botkins"): they stay so. `extra` are the plugins' servers.
    fn for_turn(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _bot: &str, _routes: &Map, _extra: &PluginSession) -> BoxFuture<Result<ServersReady>> {
        Box::pin(async { Ok(ServersReady::default()) })
    }
    /// Signs in to a remote server for a session: `{ accessToken, ... }` or null.
    fn sign_in(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _request: &Value) -> BoxFuture<Result<Value>> {
        Box::pin(async { Ok(Value::Null) })
    }
    /// Starts connecting what the bot's next turn will need.
    fn warm(&self, _ws: &Arc<Workspace>, _bot: &str) {}
    /// Somebody left the team: the accounts they connected go, with what the vault keeps of them.
    fn forget_person(&self, _person: &str) {}
    /// Stops the work a server took on for a chat, by the id of its row. Nothing when there is none.
    fn stop_task(&self, _ws: &Arc<Workspace>, _chat: &str, _id: &str) -> Option<BoxFuture<Result<()>>> {
        None
    }
}

pub trait Skills: Send + Sync {
    /// `{ directories, disabled }` for a bot, as a session's spec has them.
    fn for_bot(&self, _state: &State, _bot: &Bot, _member: bool) -> Value {
        json!({"directories": [], "disabled": []})
    }
}

pub trait Scripts: Send + Sync {
    /// The script commands that can run, as the "/" menu lists them, without the names in `taken`.
    fn choices(&self, _state: &State, _taken: &[String]) -> Vec<Value> {
        Vec::new()
    }
    /// The script command a message is, `{ name, args }`, when it is one of the person's.
    fn command_in(&self, _state: &State, _chat: &Chat, _prompt: &str) -> Option<Value> {
        None
    }
    /// Runs it in the turn and writes its answer. False when the harness has a command of that
    /// name: the message then goes to the bot as any other. `taken` are the harness's commands.
    fn run(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _command: &Value, _taken: &[String]) -> BoxFuture<Result<bool>> {
        Box::pin(async { Ok(false) })
    }
}

/// A turn's tools, sorted by how the model is told of them.
#[derive(Clone, Default)]
pub struct PreparedTools {
    /// "all" when every tool is listed, "bridge" when some are found on demand.
    pub mode: &'static str,
    pub always: Vec<Tool>,
    pub deferred: Vec<Tool>,
    /// What the model is listed, the tools that find and call others among them.
    pub exposed: Vec<Tool>,
    /// The line of the prompt that names what can be found.
    pub deferred_line: String,
}

/// How a session that began earlier sent each tool.
#[derive(Clone, Debug, Default)]
pub struct Loading {
    /// "always" or "deferred", by tool.
    pub kept: Map,
    /// Whether the session finds tools on demand and has to go on so.
    pub keeps_deferring: bool,
}

pub trait Policy: Send + Sync {
    /// Sorts what the turn could use into what it has, and how it is told of it.
    fn prepare(
        &self,
        _ws: &Arc<Workspace>,
        _turn: &Arc<Turn>,
        _bot: &str,
        candidates: Vec<Tool>,
        _servers: &ServersReady,
        _loading: Option<&Loading>,
    ) -> PreparedTools {
        PreparedTools { mode: "all", exposed: candidates.clone(), always: candidates, ..PreparedTools::default() }
    }
    /// Eligibility for scheduling only. Every actual call still needs its
    /// own live admission. An unknown tool runs alone.
    fn independent_read(&self, _tool: &Tool) -> bool {
        false
    }

    /// Live policy material for the *private* turn access key. Never expose it
    /// in a message or use it as a substitute for a dispatch-time grant check.
    fn authority_for(&self, _ws: &Workspace, _state: &State, _turn: &Arc<Turn>) -> Value {
        Value::Null
    }
    /// Optional guidance for a read already available under this turn's policy.
    fn suggest(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _candidates: &[Tool], _prompt: &str) -> Option<Value> {
        None
    }
    /// "always", "deferred", "off" or "denied" for one tool in a turn.
    fn of(&self, _ws: &Arc<Workspace>, _state: &State, _turn: &Arc<Turn>, _bot: &str, _tool: &str, _family: Option<&str>) -> &'static str {
        "always"
    }
    /// Whether the person switched a tool off, for the bot or for the whole computer. For work whose
    /// own tools no approval holds back, such as the review of what a bot learned.
    fn switched_off(&self, _state: &State, _bot: &str, _tool: &str, _family: Option<&str>) -> bool {
        false
    }
    /// "deferred" when tools are found on demand on Botkins' harness, else "always".
    fn loading(&self, _state: &State) -> &'static str {
        "always"
    }
    /// Whether a tool is known to change nothing, by its name alone. False when that isn't known.
    fn only_reads(&self, _tool: &str) -> bool {
        false
    }
}

pub trait Router: Send + Sync {
    /// Whether the person turned it on and gave it models.
    fn is_ready(&self, _state: &State) -> bool {
        false
    }
    /// The model a router's choice stands for now.
    fn resolve(&self, _state: &State, _choice: &Value, _chat: Option<&Chat>) -> Option<Value> {
        None
    }
    /// Picks the model, and the plan of work, for a turn that is routed. Called for every turn that
    /// could be.
    fn prepare(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _prompt: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    /// Reviews and mends what the turn's root wrote, when the plan says so. Gives the final reply.
    fn after(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, text: String, _ask: AskSession) -> BoxFuture<Result<String>> {
        Box::pin(async { Ok(text) })
    }
    /// The turn is over: puts away what it made, and settles its trace and saving.
    fn end(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> BoxFuture<()> {
        Box::pin(async {})
    }
    /// [`Router::prepare`] for one bot of a group's or a project's chat, whose turn this is now
    /// ([`Turn::speaking`]). Nothing when it isn't routed. A turn that runs again keeps its route.
    fn prepare_speaker(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _speaker: Speaker) -> BoxFuture<Result<Option<RoutedSpeaker>>> {
        Box::pin(async { Ok(None) })
    }
    /// A routed bot of the group is done: its trace goes on its reply, and its saving is counted.
    fn settle_speaker(&self, _state: &mut State, _chat: &str, _run: &str, _bot: &str) {}
}

/// A bot of a group that is about to answer.
#[derive(Clone, Debug, Default)]
pub struct Speaker {
    pub bot: String,
    /// The person's message.
    pub prompt: String,
    /// The files that reach its model with what it hasn't read.
    pub attachments: Vec<Value>,
    pub folder: PathBuf,
}

/// What the router decided for one bot of a group.
#[derive(Clone, Debug, Default)]
pub struct RoutedSpeaker {
    /// The model it answers with now.
    pub model: Option<Value>,
    /// What its workers found, which goes to the bot after the messages.
    pub note: String,
    /// Its reply is a draft: held back until it was judged.
    pub drafts: bool,
    /// [`Router::after`] has to look at the reply.
    pub reviews: bool,
}

pub trait Artifacts: Send + Sync {
    /// Messages were added to a chat: the files they show are noted.
    fn said(&self, _ws: &Arc<Workspace>, _chat: &str) {}
    /// A tool started or ended in a turn.
    fn tool(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _bot: &str, _event: &Value) {}
    fn turn_over(&self, _run: &str) {}
    /// Where a bot saves what it makes for this chat.
    fn folder(&self, ws: &Workspace, _state: &State, _chat: &Chat, bot: &str) -> PathBuf {
        ws.dir().join("files").join(bot)
    }
}

pub trait Surfaces: Send + Sync {
    /// Puts the cards a turn made on the reply they belong to. `from` is where its replies begin.
    fn attach(&self, _state: &mut State, _chat: &str, _run: &str, _bot: Option<&str>, _from: usize) {}
    /// Whether a run has cards that no message holds yet.
    fn are_pending(&self, _run: &Run) -> bool {
        false
    }
}

pub trait Widgets: Send + Sync {
    /// From the permitted tools, offer only the reviewed read and the widget publisher.
    fn refresh_tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _tools: &[Tool]) -> Result<Vec<Tool>> {
        Err(Error::new("This widget is no longer available."))
    }

    /// Refuses when the widget a turn is to refresh is no longer there or has changed.
    fn check(&self, _state: &State, _chat: &Chat, _run: &Run) -> Result<()> {
        Err(Error::new("This widget is no longer available."))
    }
}

pub trait Orchestration: Send + Sync {
    /// The model delegated work runs on, when a rule decides it: `{ selection, trace? }`.
    fn decide(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _choice: &Value) -> BoxFuture<Result<Option<Value>>> {
        Box::pin(async { Ok(None) })
    }
    /// Refuses when the rules no longer allow the model with what the turn uses.
    fn check(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _choice: &Value, _needs: &Value) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
}

pub trait Compute: Send + Sync {
    /// Stop the commands of a forcibly ended turn.
    fn cancel_run(&self, _run: &str) {}
    /// A supervised command can legitimately run without emitting any output.
    fn owns(&self, _run: &str, _tool: &str) -> bool {
        false
    }

    /// Whether the command that a call of a chat started still runs. It can outlive its turn, and the engine and the host as well.
    fn runs(&self, _chat: &str, _tool: &str) -> BoxFuture<bool> {
        Box::pin(async { false })
    }
    /// Ends that command, background work or not. True once it is gone.
    fn stop_tool(&self, _chat: &str, _tool: &str) -> BoxFuture<bool> {
        Box::pin(async { false })
    }

    /// Where the commands of a session run, as a session's spec has it, or nothing for here.
    fn execution(&self, _state: &State, _chat: &Chat, _bot: &str, _run: Option<&str>, _interactive: bool) -> Option<Value> {
        None
    }
}

/// What a bot is told of the person.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Known {
    /// The bot's profile files, which stay the same while a session lasts.
    pub profile: String,
    /// `tools`, `preferences`, `people`, `domains`, `synthesis`, `memory`, each cut to its room.
    pub parts: Map,
}

pub trait Personal: Send + Sync {
    /// Does what takes long and is done once, such as reading the patterns a memory is checked against. Called when nobody waits,
    /// before the state is held for [`Self::context`].
    fn ready(&self) {}
    fn context(&self, _prompting: &Prompting) -> Known {
        Known::default()
    }
    /// The parts as one text, in the order that keeps a model's cache warm.
    fn compose(&self, _parts: &Map) -> String {
        String::new()
    }
}

pub trait Recipes: Send + Sync {
    /// The recipes that fit a request, as a note after it, or nothing.
    fn suggestions(&self, _prompting: &Prompting, _prompt: &str) -> String {
        String::new()
    }
}

pub trait Isolation: Send + Sync {
    /// Asks the model by way of a container that reaches nothing. `turns` is the conversation so
    /// far, `[{ role, text }]`, and `model` the choice, which has to be one with a key of its own.
    fn reply(&self, _ws: &Arc<Workspace>, _model: &Value, _bot_name: &str, _turns: Vec<Value>, _cancel: &CancellationToken) -> BoxFuture<Result<String>> {
        Box::pin(async { Err(Error::new("Isolated chats aren't available on this host.")) })
    }
}

pub trait Homes: Send + Sync {
    /// The home folder and the variables commands of this turn run with, as a session's spec has
    /// them, or null for the computer's own.
    fn shell_home(&self, _ws: &Workspace, _state: &State, _turn: &Arc<Turn>) -> Value {
        Value::Null
    }
}

pub trait Plans: Send + Sync {
    /// How much of a plan is used, by the provider's id: `{ limits: [{ label, percentUsed, … }] }`,
    /// or null when that isn't known.
    fn usage(&self, _ws: &Arc<Workspace>, _provider: &str) -> BoxFuture<Value> {
        Box::pin(async { Value::Null })
    }
}
