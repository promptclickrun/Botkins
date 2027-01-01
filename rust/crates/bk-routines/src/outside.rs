//! What the routines, reminders and panels ask of other parts of the host.
//!
//! The JavaScript host calls them through the workspace (`ws.board`, `ws.spaces`, `ws.frames`, `ws.proactive`
//! and so on). Their crates are not here, so this crate says what it needs in one trait whose methods have an
//! answer for a host without that part. Whoever wires the host implements it with the real ones.
//!
//! A method that is given `state` is called while the state is held: it must not ask the workspace for it again.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::{Error, Json, Map, Result, Value, json};
use bk_core::{Sent, Turn, Workspace};
use bk_state::{Chat, State};

use crate::script::Remote;

/// A host that has none of the other parts.
#[derive(Debug, Default, Clone, Copy)]
pub struct Alone;

impl Outside for Alone {}

/// What panels ask of the spaces: the pages that hold them.
pub trait Spaces: Send + Sync {
    /// The space a panel is on.
    fn of(&self, _state: &State, _panel: &Value) -> Value {
        json!({})
    }
    /// A space by its name or id, among those these people can open. Refuses when there is none.
    fn find(&self, _state: &State, _named: &str, _people: &[String]) -> Result<Value> {
        Err(Error::new("Unknown space."))
    }
    /// A space by its id. Refuses when there is none.
    fn get(&self, _state: &State, _id: &str) -> Result<Value> {
        Err(Error::new("Unknown space."))
    }
    /// The spaces these people can all open.
    fn open(&self, _state: &State, _people: &[String]) -> Vec<Value> {
        Vec::new()
    }
    /// What all of these people may do in a space: "own", "edit", "view", or nothing.
    fn can_all(&self, _state: &State, _space: &Value, _people: &[String]) -> Option<&'static str> {
        None
    }
    /// What a person may do in a space: "own", "edit" or "view", or nothing when they can't open it.
    fn can(&self, _state: &State, _space: &Value, _person: &str) -> Option<&'static str> {
        None
    }
    /// The Today page of a person; made when it isn't there.
    fn today(&self, _state: &mut State, _person: &str) -> Value {
        json!({})
    }
    /// The person who made a space.
    fn maker(&self, _space: &Value) -> String {
        "owner".into()
    }
    /// Whether a person sees the panels of a bot.
    fn sees_bot(&self, _state: &State, _person: &str, _bot: &str) -> bool {
        true
    }
    /// The panels of a space, in order.
    fn panels(&self, state: &State, space: &str) -> Vec<Value> {
        state.docs(bk_state::Docs::Panels).iter().filter(|panel| panel.text("spaceId") == Some(space)).cloned().collect()
    }
    /// Notes that something in a space changed.
    fn touch(&self, _state: &mut State, _space: &str, _at: i64) {}
    /// The space a person's cards of this kind (feed, idea, goal) go to, when there is one a routine may write in.
    fn for_cards(&self, _state: &State, _person: &str, _kind: &str) -> Option<Value> {
        None
    }
    /// A space that is one app, to be changed together with its panel.
    fn rename_standalone(&self, _state: &mut State, _space: &str, _panel: &str, _title: &str) {}
    /// Takes a standalone space away with its app, for the person who asks. The link is told that it is gone.
    fn remove(&self, _ws: &Arc<Workspace>, _space: &str, _person: &str) -> Result<()> {
        Err(Error::new("Unknown space."))
    }
}

/// The pages that html blocks of panels are kept as (the JavaScript's `ws.frames`).
/// Each method that keeps or reads a page is given the state its caller holds (`&mut` to change or recover, `&` to read): none of
/// them may ask the workspace for it.
pub trait Frames: Send + Sync {
    /// The fields a page is kept by, checked: `{ html, json }` from `{ html, data? }`; `data` is there only when it was sent.
    fn fields(&self, _page: &Value) -> Result<Value> {
        Err(Error::new("Pages can't be kept on this host."))
    }
    fn create(&self, _state: &mut State, _owner: &str, _bot: &str, _page: &Value, _options: &Value) -> Result<String> {
        Err(Error::new("Pages can't be kept on this host."))
    }
    fn update(&self, _state: &mut State, _frame: &str, _page: &Value, _options: &Value) -> Result<()> {
        Err(Error::new("Pages can't be kept on this host."))
    }
    fn html(&self, _state: &State, _frame: &str) -> String {
        String::new()
    }
    fn data(&self, _state: &State, _frame: &str) -> Value {
        Value::Null
    }
    fn has_sqlite(&self, _state: &State, _frame: &str) -> bool {
        false
    }
    /// `{ hasSqlite, liveVersion, versions }`.
    fn versions(&self, _state: &State, _frame: &str) -> Value {
        json!({"hasSqlite": false, "versions": []})
    }
    /// Takes away the pages of an owner that are not in `keep`.
    fn remove_owner(&self, _state: &mut State, _owner: &str, _keep: &[String]) {}
    /// Finishes a rollback that was cut short.
    fn recover_rollback(&self, _state: &mut State, _frame: &str) {}
    fn query(&self, _state: &State, _frame: &str, _sql: &str, _params: &Value) -> Result<Value> {
        Err(Error::new("This panel does not have a SQLite database enabled. Publish it with sqlite: true first."))
    }
    fn exec(&self, _state: &State, _frame: &str, _sql: &str, _params: &Value) -> Result<Value> {
        Err(Error::new("This panel does not have a SQLite database enabled. Publish it with sqlite: true first."))
    }
}

/// What a routine of the proactive helper needs of it. A host without it never wakes such a routine.
#[async_trait]
pub trait Proactive: Send + Sync {
    /// Keep the existing routine clock asleep when no proactive check is enabled.
    fn sync_due(&self, _ws: &Arc<Workspace>, _now: i64) {}
    fn monitoring(&self, _ws: &Workspace, _state: &State) -> bool {
        false
    }
    /// Decides, with no model, whether this tick wakes the bot for its person: the check, or nothing.
    fn wake(&self, _ws: &Arc<Workspace>, _bot: &str, _trigger: &str, _now: i64, _person: &str, _extra: &Value) -> Option<Value> {
        None
    }
    /// A due wake was skipped (a turn was busy).
    fn skip_wake(&self, _ws: &Arc<Workspace>, _bot: &str, _person: &str, _trigger: &str, _now: i64, _why: &str) {}
    /// A proactive schedule came due: opens its window.
    fn schedule_opening(&self, _ws: &Arc<Workspace>, _bot: &str, _chat: &str, _now: i64) {}
    /// Final check under the same lock as the post and receipt.
    fn delivery_allowed(&self, _state: &mut State, _bot: &str, _person: &str, _run: &str) -> bool {
        false
    }
    /// Whether this is still the person's routine for the bot.
    fn current(&self, _state: &State, _chat: &Chat, _person: &str) -> bool {
        false
    }
    /// The chat an alert for this person from this bot goes in.
    fn chat_target(&self, _ws: &Arc<Workspace>, _state: &mut State, _bot: &str, _person: &str) -> Option<String> {
        None
    }
    /// What an alert carries.
    fn alert_of(&self, _state: &State, _run: &str, _check: Option<&Value>) -> Value {
        Value::Null
    }
    /// What the person was told, so it is not said again.
    fn receipt(&self, _state: &mut State, _bot: &str, _person: &str, _keys: &Value, _at: i64) {}
    /// The person's routine was paused or resumed.
    fn routine_switched(&self, _ws: &Arc<Workspace>, _state: &mut State, _chat: &str, _enabled: bool) {}
    /// The person's routine was removed.
    fn routine_removed(&self, _ws: &Arc<Workspace>, _state: &mut State, _chat: &str) {}
    /// What a person may hear of: whether a request or a run is theirs.
    fn scope<'a>(&'a self, _ws: &'a Workspace, _state: &'a State, _person: &'a str) -> Scope<'a> {
        Scope::everything()
    }
    /// The keys of what the proactive helper told the person lately.
    fn told(&self, _ws: &Arc<Workspace>, _person: &str, _now: i64) -> Vec<String> {
        Vec::new()
    }
    /// How often, in minutes, one of the person's bots watches for this kind of thing, if any does.
    fn watching(&self, _ws: &Arc<Workspace>, _person: &str, _kind: &str) -> Option<i64> {
        None
    }
    /// A place transition for the proactive helper: what it did.
    async fn on_geofence(&self, _ws: &Arc<Workspace>, _event: &Value) -> Value {
        json!({"delivered": false, "reason": "unavailable"})
    }
    /// Whether the person's alerts for this bot are on.
    fn eligible(&self, _state: &State, _person: &str, _bot: &str) -> bool {
        true
    }
    /// Brings the person's feed up to date at a routine's tick.
    fn refresh_feed(&self, _ws: &Arc<Workspace>, _chat: &str, _trigger: &str) {}
}

/// What of the state a person may hear a reminder of (the JavaScript's `Proactive.scope`).
pub struct Scope<'a> {
    pub request: Box<dyn Fn(&Value) -> bool + 'a>,
    pub run: Box<dyn Fn(&bk_state::Run) -> bool + 'a>,
}

impl Scope<'_> {
    /// Everything: a host with no teams.
    pub fn everything() -> Self {
        Self { request: Box::new(|_| true), run: Box::new(|_| true) }
    }
}

/// Everything else the parts of this crate ask of the host. Each method has the answer of a host without that part.
#[async_trait]
pub trait Outside: Send + Sync {
    /// The spaces.
    fn spaces(&self) -> &dyn Spaces {
        &Absent
    }
    /// The pages of html blocks.
    fn frames(&self) -> &dyn Frames {
        &Absent
    }
    /// The proactive helper.
    fn proactive(&self) -> &dyn Proactive {
        &Absent
    }
    /// What runs the script of this run elsewhere than as a plain process: under a lease of compute (`ws.compute`).
    fn remote(&self, _state: &State, _chat: &Chat, _run: &str) -> Option<Arc<dyn Remote>> {
        None
    }

    /// Checks a model against the catalog. Gives it as it is kept.
    async fn validate_model(&self, _ws: &Arc<Workspace>, value: &Value) -> Result<Value> {
        Ok(value.clone())
    }
    /// Answers one question to the routines default model, with no tools: the text, or nothing when it takes too long.
    async fn classify(&self, _ws: &Arc<Workspace>, _instructions: &str, _prompt: &str, _model: Value, _timeout_ms: u64) -> Result<Option<String>> {
        Ok(None)
    }
    /// Takes a chat away with all that belongs to it. The default removes it from the state after every feature has been told.
    async fn delete_chat(&self, ws: &Arc<Workspace>, chat: &str) -> Result<()> {
        let features = ws.every_feature();
        let mut state = ws.write();
        if state.chat(chat).is_none() {
            return Err(Error::new("Unknown chat"));
        }
        for feature in &features {
            feature.chats_go(ws, &mut state, &[chat.to_owned()]);
        }
        state.remove_chat(chat);
        Ok(())
    }
    /// The time zone the owner's window reported last.
    fn owner_client_zone(&self, _ws: &Workspace) -> Option<String> {
        None
    }
    /// What the link knows for a routine's notification targets: `{ team?, devices, host, profiles, ownerName }`.
    fn notify_data(&self, _ws: &Workspace) -> Value {
        Value::Null
    }
    /// Checks the channel destinations of a routine in the state the caller holds: `keep` are the ones it has.
    fn check_notify_channels(&self, _state: &State, _list: &Value, _keep: &Value) -> Result<Value> {
        Err(Error::new("Channels aren't available on this computer."))
    }
    /// Says in words where a routine's channel notifications go, in the state the caller holds.
    fn describe_notify_channels(&self, _state: &State, _list: &Value) -> Value {
        json!([])
    }

    /// The person's Feed Brief.
    fn feed_brief(&self, _state: &State, _person: &str) -> String {
        String::new()
    }
    /// What Botkins learned of the person's taste in a bot's Feed.
    fn feed_taste(&self, _ws: &Workspace, _bot: &str) -> String {
        String::new()
    }
    /// Puts a card on the Feed, Ideas or Goals. Gives its id.
    fn post_card(&self, _state: &mut State, _bot: &str, _card: &Value, _space: Option<&str>, _person: &str, _extra: &Value) -> Result<String> {
        Err(Error::new("Cards can't be posted on this host."))
    }
    /// Sets what a posted card carries.
    fn mark_card(&self, _state: &mut State, _card: &str, _fields: &Value) {}
    /// Notes that messages of a chat were added (for the files they show).
    fn messages_added(&self, _ws: &Arc<Workspace>, _chat: &str) {}

    /// The tool scopes of a routine are forgotten.
    fn clear_tool_scopes(&self, _ws: &Arc<Workspace>, _chat: &str, _schedule: Option<i64>) {}
    /// Whether the tool policy lets this turn of the person's give a routine a saved credential.
    fn may_use_credential(&self, _ws: &Arc<Workspace>, _state: &State, _turn: &Arc<Turn>, _bot: &str) -> bool {
        false
    }
    /// The widget of a schedule entry, which another part of the host keeps.
    fn widgets(&self) -> &dyn Widgets {
        &Absent
    }
    /// Asks the person whether a script command may be run by a routine: `Some(true)` for a yes.
    async fn ask_to_schedule(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _what: &str, _about: Vec<String>) -> Result<bool> {
        Err(Error::new("The person is not there to decide."))
    }
    /// Asks the person to review a routine's script: a yes when they approved.
    async fn review_script(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _title: &str, _detail: &str) -> Result<bool> {
        Err(Error::new("The person is not there to decide."))
    }
    /// Names the script command a routine's text runs, if it is one (`scriptInvocation`).
    fn script_invocation(&self, _ws: &Workspace, _text: &str) -> Option<String> {
        None
    }
    /// Whether the person's bots may use a credential for the routine's input, with what is needed (`secureInputs`).
    fn secure_inputs(&self) -> &dyn SecureInputs {
        &Absent
    }
    /// Goes on with a script routine's run as the bot's turn, in the chat the script's turn holds.
    ///
    /// The contract, for whoever keeps the engine: it is called with the state held (`state`), in the same hold that wrote the end of
    /// the script's part of the run, so it must not ask the workspace for the state. `held` is the turn that has the chat. The
    /// engine makes the bot's turn of the SAME run (`held.run_id`: the run, its automatic message and `run.recovery.extra` are
    /// already written), and hands the chat from `held` to it with `ws.active.hand_on(state, held, &next)`, so the chat is never
    /// free in between and a person's message can't take it. It gives what starts the turn; the caller calls that after the state
    /// is let go. When it refuses, nothing was changed and the chat stays `held`'s: the caller ends the run as failed.
    fn follow_up(&self, _ws: &Arc<Workspace>, _state: &mut State, _held: &Arc<Turn>) -> Result<GoOn> {
        Err(Error::new("This host can't start the follow-up turn of a script."))
    }
    /// Starts the workflows that watch a place transition (the workflows crate's).
    async fn workflows_on_geofence(&self, _ws: &Arc<Workspace>, _event: &Value) -> Vec<Value> {
        Vec::new()
    }
    /// The private one-shot follow-up jobs that are due, each started; the number of them.
    async fn run_private_jobs(&self, _ws: &Arc<Workspace>, _now: i64) -> usize {
        0
    }
    /// The soonest time a private follow-up job is due, if any.
    fn next_private_job(&self, _ws: &Workspace) -> Option<i64> {
        None
    }
    /// The questions people have not answered, as the reminders see them.
    fn open_requests(&self, _ws: &Workspace) -> Vec<Value> {
        Vec::new()
    }
    /// A to-do reminder of the owner that came due: fires it. Gives whether one was sent.
    fn stage_inbox_todos(&self, _ws: &Arc<Workspace>, _now: i64) -> bool {
        false
    }
    /// The soonest time a to-do reminder of the owner comes due, if any.
    fn next_inbox_todo(&self, _ws: &Workspace) -> Option<i64> {
        None
    }
    /// A step's text that the store keeps out of memory, as a routine's run detail shows it.
    fn step_output(&self, _run: &str, _step: &str) -> Option<String> {
        None
    }
    /// The check a finished proactive run carried.
    fn proactive_check(&self, _run: &str) -> Option<Value> {
        None
    }
    /// A frame, or the options of a message a person's turn is sent with, from a member's id.
    fn member_author(&self, ws: &Workspace, state: &State, member: &str) -> Map {
        ws.people(state).author(member)
    }
}

/// What starts a turn that was begun while the state was held (see [`Outside::follow_up`]). It runs once, with the state let go.
pub type GoOn = Box<dyn FnOnce() + Send>;

/// What a routine's script input needs of the saved credentials and the standing grants.
#[async_trait]
pub trait SecureInputs: Send + Sync {
    /// Checks the input's credential and endpoint: `{ credentialId, url, header? }` or the reason it can't be used.
    fn checked(&self, _ws: &Workspace, _bot: &str, _input: &Value) -> Result<Value> {
        Err(Error::new("Unlock saved credentials on this computer first."))
    }
    /// The name and source of a saved API key, as the approval card names them.
    fn key_of(&self, _ws: &Workspace, _id: &str) -> Option<(String, String)> {
        None
    }
    /// Gives the routine's input a standing grant, bound to exactly these settings. `previous` is what it had. Called with
    /// the state held.
    fn approve(&self, _ws: &Workspace, _state: &State, _chat: &str, _bot: &str, _entry: &Value, _previous: Option<&Value>) -> Result<()> {
        Err(Error::new("Unlock saved credentials on this computer first."))
    }
    /// Takes the input's grant back.
    fn drop_grant(&self, _ws: &Workspace, _chat: &str, _bot: &str, _entry: &Value) {}
    /// Reads the input's resource once, with the saved key, and gives the response body.
    async fn read(&self, _ws: &Arc<Workspace>, _chat: &str, _entry: &Value) -> Result<String> {
        Err(Error::new("The routine needs fresh approval for its API input."))
    }
}

/// What a schedule entry made by a widget needs of the part that keeps widgets.
pub trait Widgets: Send + Sync {
    /// Refreshes the widget; the turn it started.
    fn dispatch(&self, _ws: &Arc<Workspace>, _chat: &str, _entry: &Value, _trigger: &str) -> Result<Option<Sent>> {
        Err(Error::new("This widget is no longer available."))
    }
    /// A widget's refresh is being paused or resumed, in the state the caller holds. `entry` is the schedule entry as it will be kept: it may
    /// be changed (a pause keeps how often the widget refreshed there). When it refuses, nothing was changed and the entry stays as it was.
    fn switched(&self, _state: &mut State, _entry: &mut Value, _enabled: bool) -> Result<()> {
        Ok(())
    }
    /// Tools a bot has for widgets, as the panels offer them.
    fn tools(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> Vec<bk_core::Tool> {
        Vec::new()
    }
    /// Views of home widgets, for the snapshot.
    fn views(&self, _state: &State) -> Value {
        json!([])
    }
}

/// The answer of a part that isn't there.
struct Absent;

impl Spaces for Absent {}
impl Frames for Absent {}
#[async_trait]
impl Proactive for Absent {}
impl Widgets for Absent {}
#[async_trait]
impl SecureInputs for Absent {}
