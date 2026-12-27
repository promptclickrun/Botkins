//! What upkeep asks of the rest of the host. Each method has an answer for a host without that part,
//! so a crate that builds on this one starts with nothing and gives what it has.
//!
//! These are the parts that are not in this crate: the learning policy, the hill climber's ledger and
//! the rules of what it may write to a profile file, measured learned skills, the folders of goals and
//! the sharing of spaces.

use std::path::Path;

use bk_base::Value;
use bk_state::State;

/// The learning policy (`learning-policy.mjs`), which is only there when the host turns it on.
pub trait Policy: Send + Sync {
    /// Whether the policy decides who learns. Without it, the person's switches do.
    fn enabled(&self) -> bool {
        false
    }
    /// Moves on whenever learning turns off anywhere: a review of an older epoch must not write.
    fn epoch(&self) -> i64 {
        0
    }
    /// Whether this bot may learn. Called with the state held, which the answer reads.
    fn allows(&self, _state: &State, _bot_id: &str) -> bool {
        true
    }
    /// Whether the host allows learning at all (`hostAllows(record)`).
    fn host_allows(&self) -> bool {
        true
    }
}

/// What a measure of a learned skill is checked with.
pub struct MeasureCheck<'a> {
    pub bot_id: Option<&'a str>,
    /// The skill's measure as it is now.
    pub existing: Option<&'a Value>,
    /// "patch" or "inverse".
    pub mode: &'a str,
}

/// The feed votes the hill climber counts as private receipts (`hillClimber.state(botId).feedVotes`).
#[derive(Clone, Debug, Default, PartialEq)]
pub struct FeedVotes {
    /// The learning epoch they were taken in.
    pub epoch: i64,
    /// `{id, key}` of each vote, oldest first.
    pub rows: Vec<(String, String)>,
}

/// Says whether a message of a chat may be reviewed.
pub type ReviewFilter<'a> = Box<dyn Fn(&bk_state::Chat, &bk_state::Message) -> bool + 'a>;

/// The hill climber, learned skills and goal folders.
pub trait Hill: Send + Sync {
    /// `validLesson(row, slot)` of `hill-lessons.mjs`.
    fn valid_lesson(&self, _row: &Value, _slot: &str) -> bool {
        false
    }
    /// `validateSkillMeasure` of `learned-skills.mjs`: the reason when it is refused.
    fn validate_skill_measure(&self, _state: &State, _measure: &Value, _check: &MeasureCheck) -> Result<(), String> {
        Err("workspace-op-invalid-value".into())
    }
    /// `unattendedWrite(file, before, after, undoLines)` of `hill-climber.mjs`: the sentence that refuses the write.
    fn unattended_write(&self, _file: &str, _before: &str, _after: &str, _undo_lines: &[String]) -> Option<String> {
        None
    }
    /// `BUDGET[file]`: how many lines a profile file may have.
    fn profile_budget(&self, _file: &str) -> Option<usize> {
        None
    }
    /// What the hill climber added to a bot's files (`ws.hillClimber.ledger(botId, Infinity).map(c => c.change)`).
    fn added_lines(&self, _bot_id: &str) -> Vec<String> {
        Vec::new()
    }
    /// The bytes the notes of a goal take now (`listGoalNotes(...).totalBytes`).
    fn goal_notes_bytes(&self, _data: &Path, _goal: &str) -> usize {
        0
    }
    /// Moves old letters of a goal aside (`rotateGoalBriefs`).
    fn rotate_goal_briefs(&self, _data: &Path, _goal: &str) {}
    /// A learned skill of this bot changed: its files and its sessions are made again.
    fn skills_changed(&self, _bot_id: &str) {}
    /// `isRouterChoice(choice)`: the choice is the router, which picks a model per turn.
    fn is_router_choice(&self, _choice: &Value) -> bool {
        false
    }
    /// `cheapModel(choice, models)`: a cheaper model of the same provider, when there is one, given the models the host lists.
    fn cheap_model(&self, _choice: &Value, _models: &[Value]) -> Option<Value> {
        None
    }
    /// `ws.hillClimber.reviewFilter(botId)`: what says whether a message may be reviewed at all. Called with the state held.
    fn review_filter<'a>(&'a self, _state: &'a State, _bot_id: &'a str) -> ReviewFilter<'a> {
        Box::new(|_, _| true)
    }
    /// The narrower-purpose admission for memory extraction and quiet scheduling.
    fn memory_filter<'a>(&'a self, state: &'a State, bot_id: &'a str) -> ReviewFilter<'a> {
        self.review_filter(state, bot_id)
    }
    /// `ws.hillClimber.signals(botId)`: what was noticed of a bot's chats (`{chat, t, kind, costly, epoch}`).
    fn signals(&self, _bot_id: &str) -> Vec<Value> {
        Vec::new()
    }
    /// `ws.hillClimber.state(botId).turns`: how many turns were counted, by day.
    fn turns(&self, _bot_id: &str) -> Value {
        Value::Null
    }
    /// `ws.hillClimber.ledger(botId, Infinity)`: every change the hill climber made.
    fn ledger(&self, _bot_id: &str) -> Vec<Value> {
        Vec::new()
    }
    /// The repair threads of a bot that are still open (`ws.hillClimber.openRepairs(botId)`): `{id, label, status, openedAt, ..}`.
    fn open_repairs(&self, _bot_id: &str) -> Vec<Value> {
        Vec::new()
    }
    /// The feed votes of a bot, when it has any (`ws.hillClimber.state(botId).feedVotes`).
    fn feed_votes(&self, _bot_id: &str) -> Option<FeedVotes> {
        None
    }
    /// Keeps the feed votes of a bot (`ws.hillClimber.saveState`).
    fn save_feed_votes(&self, _bot_id: &str, _votes: FeedVotes) {}
    /// Whether a bot is busy with a hill-climber retro (`ws.hillClimber.running.has`).
    fn retro_running(&self, _bot_id: &str) -> bool {
        false
    }
}

/// How spaces are shared (`spaces.mjs`), which decides what of the board is private to the owner.
pub trait Spaces: Send + Sync {
    /// Whether the space is the owner's own and shared with nobody (`privateBoardItem`).
    fn is_private(&self, _state: &State, _space_id: &str) -> bool {
        false
    }
    /// Notes that a space changed (`ws.spaces.touch`).
    fn touch(&self, _state: &mut State, _space_id: &str, _at: i64) {}
}

/// What the Proactive agent knows that a pass with tools needs.
pub trait Proactive: Send + Sync {
    /// The chat of the routine the agent keeps for this bot and person, when it is on (`proactive.routine(botId, person)`).
    fn routine_chat(&self, _state: &State, _bot_id: &str, _person: &str) -> Option<String> {
        None
    }
}

/// Everything upkeep stands on that this crate does not hold.
#[derive(Clone)]
pub struct Links {
    pub policy: std::sync::Arc<dyn Policy>,
    pub hill: std::sync::Arc<dyn Hill>,
    pub spaces: std::sync::Arc<dyn Spaces>,
    pub proactive: std::sync::Arc<dyn Proactive>,
    pub neighbours: std::sync::Arc<dyn bk_memory::ground::Neighbours>,
}

struct Nothing;
impl Policy for Nothing {}
impl Hill for Nothing {}
impl Spaces for Nothing {}
impl Proactive for Nothing {}

impl Default for Links {
    fn default() -> Self {
        let nothing = std::sync::Arc::new(Nothing);
        Self {
            policy: nothing.clone(),
            hill: nothing.clone(),
            spaces: nothing.clone(),
            proactive: nothing,
            neighbours: std::sync::Arc::new(bk_memory::ground::Alone),
        }
    }
}
