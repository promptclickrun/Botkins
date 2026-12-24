//! What the cards need from features other crates own, each as a small trait whose methods answer as the
//! JavaScript does when the feature is off: recipes, workflows, plans, Link reviews, goal letters, the
//! checkout card, the folders of provider sessions and the Files list of a project. A host that has such
//! a feature hands its own to [`Seams`].

use std::path::PathBuf;
use std::sync::Arc;

use bk_base::{Error, Map, Result, Value};
use bk_core::{Turn, Workspace};
use bk_state::State;

/// The checkout (shopping) card of a chat, the part the side pane touches.
pub trait Checkout: Send + Sync {
    /// Whether a checkout is going on in this workspace.
    fn is_active(&self) -> bool {
        false
    }
    /// The person closed the pane or removed the Screen panel of an owner-only chat: the checkout is
    /// dismissed (the panel's id is given for a removed panel). Runs on its own; nothing waits for it.
    fn dismiss(&self, _ws: &Arc<Workspace>, _chat: &str, _panel: Option<&str>) {}
}

/// What workflows give a card: the run it belongs to, an approval, and a manual start. Every method
/// is made while no state is held.
pub trait Workflows: Send + Sync {
    /// Whether this host has workflows.
    fn available(&self) -> bool {
        false
    }
    /// The workflow run of an id (`{ id, status, pendingApproval?: { nodeId } }`).
    fn find_run(&self, _ws: &Arc<Workspace>, _id: &str) -> Option<Value> {
        None
    }
    /// A person approved or rejected the step a workflow waits on; `decision` is "approved" or "rejected".
    fn respond_approval(&self, _ws: &Arc<Workspace>, _run: &str, _node: Option<&str>, _decision: &str, _note: &str) -> Result<()> {
        Err(Error::new("Workflows are not available."))
    }
    /// A person started a workflow from a card: `{ inputs, triggeredBy }`. Gives the run (`{ id, … }`).
    fn run_manual(&self, _ws: &Arc<Workspace>, _workflow: &str, _inputs: Map, _triggered_by: &str) -> Result<Value> {
        Err(Error::new("Workflows are not available."))
    }
}

/// The plan of a chat: its card, and the `plan_*` actions of it.
pub trait Plans: Send + Sync {
    /// A person used a button of a plan card. The answer is what the call returns.
    fn act(&self, _ws: &Arc<Workspace>, _chat: &str, _surface: &Value, _action: &Value, _actor: &str) -> Result<(Value, Option<bk_core::Sent>)> {
        Err(Error::new("Plans are not available."))
    }
}

/// What a recipe card's behaviour needs from the recipes feature.
pub trait Recipes: Send + Sync {
    /// Whether the library may be used in this turn.
    fn can_use(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>) -> bool {
        false
    }
    /// `render_ui` with a recipe and a data model: what it answers (its `messages` go through
    /// `Cards::apply_messages` with the recipe's provenance).
    fn render(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _args: &Value) -> Result<Value> {
        Err(Error::new("Recipe Library is unavailable in this turn."))
    }
    /// Checks that a recipe card's button is one its recipe declares and the bot is still there. Gives
    /// the id of the component the action came from.
    fn require_event(&self, _ws: &Arc<Workspace>, _state: &State, _chat: &str, _surface: &Value, _action: &Value) -> Result<String> {
        Err(Error::new("This action is not available on this recipe card."))
    }
    /// A recipe card's button asks for a workflow of the person's: what happens then (`None` when the
    /// card has no request for this source).
    fn request_workflow(&self, _ws: &Arc<Workspace>, _chat: &str, _surface: &Value, _action: &Value, _actor: &str) -> Option<Result<Value>> {
        None
    }
    /// The components of a Card Studio recipe in the state its data and the action lead to. `source` is
    /// the component the action came from and `action` its name; both are absent when only the current
    /// state is drawn again. Gives `(the state it moves to, the components)`.
    fn studio(&self, _ws: &Arc<Workspace>, _surface: &Value, _data: &Value, _source: Option<&str>, _action: Option<&str>) -> Result<(Option<String>, Value)> {
        Err(Error::new("Recipes are not available."))
    }
}

/// What a trusted Link review card does when a person uses it.
pub trait Payments: Send + Sync {
    /// Whether this host has agent payments.
    fn available(&self) -> bool {
        false
    }
    /// A person used a button of a review card.
    fn review_action(&self, _ws: &Arc<Workspace>, _chat: &str, _surface: &Value, _action: &Value) -> Result<Value> {
        Err(Error::new("Only the owner can use a trusted Link review."))
    }
}

/// The goal letters of the board.
pub trait Board: Send + Sync {
    /// The brief of a goal on a day, as the board holds it (`{ read?, … }`).
    fn read_goal_brief(&self, _ws: &Arc<Workspace>, _goal: &str, _date: &str, _actor: &str) -> Option<Value> {
        None
    }
    /// Marks the letter read or unread. Gives `{ read }`.
    fn mark_goal_letter_read(&self, _ws: &Arc<Workspace>, _goal: &str, _date: &str, _read: bool, _actor: &str) -> Result<Value> {
        Err(Error::new("Goals are not available."))
    }
}

/// The folders providers keep sessions in, which the files of a chat may come from.
pub trait SessionFolders: Send + Sync {
    /// The folder the model's runtime gives one session for its files, for each provider that has one.
    fn folders(&self, _ws: &Workspace, _session: &str) -> Vec<PathBuf> {
        Vec::new()
    }
}

/// What a project does with a file a chat made.
pub trait ProjectFiles: Send + Sync {
    /// Adds the artifact to the project's Files list, once and without a notice (a path that is
    /// already there is not added again).
    fn add_artifact(&self, _state: &mut State, _project: &str, _artifact: &str) {}
}

/// The seams a host may fill. Everything not set does nothing.
#[derive(Clone, Default)]
pub struct Seams {
    /// The checkout card.
    pub checkout: Option<Arc<dyn Checkout>>,
    /// Workflows.
    pub workflows: Option<Arc<dyn Workflows>>,
    /// Plans.
    pub plans: Option<Arc<dyn Plans>>,
    /// Recipes.
    pub recipes: Option<Arc<dyn Recipes>>,
    /// Link reviews.
    pub payments: Option<Arc<dyn Payments>>,
    /// Goal letters.
    pub board: Option<Arc<dyn Board>>,
    /// Providers' session folders.
    pub session_folders: Option<Arc<dyn SessionFolders>>,
    /// The Files list of a project.
    pub project_files: Option<Arc<dyn ProjectFiles>>,
}

struct Nothing;

impl Workflows for Nothing {}
impl Plans for Nothing {}
impl Recipes for Nothing {}
impl Payments for Nothing {}
impl Board for Nothing {}

impl Seams {
    /// Workflows, or a host without them.
    pub fn workflows(&self) -> Arc<dyn Workflows> {
        self.workflows.clone().unwrap_or_else(|| Arc::new(Nothing))
    }
    /// Plans, or a host without them.
    pub fn plans(&self) -> Arc<dyn Plans> {
        self.plans.clone().unwrap_or_else(|| Arc::new(Nothing))
    }
    /// Recipes, or a host without them.
    pub fn recipes(&self) -> Arc<dyn Recipes> {
        self.recipes.clone().unwrap_or_else(|| Arc::new(Nothing))
    }
    /// Link reviews, or a host without them.
    pub fn payments(&self) -> Arc<dyn Payments> {
        self.payments.clone().unwrap_or_else(|| Arc::new(Nothing))
    }
    /// The board, or a host without one.
    pub fn board(&self) -> Arc<dyn Board> {
        self.board.clone().unwrap_or_else(|| Arc::new(Nothing))
    }
}
