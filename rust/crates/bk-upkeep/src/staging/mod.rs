//! Upkeep staging: every change a pass wants is staged in a folder of its own, checked against the
//! rules of the stores, rebased on what is live, promoted in one go, journaled so a crash can be
//! finished or undone, and written in a ledger (`upkeep-staging.mjs`).

use bk_core::Workspace;
use bk_state::State;

use crate::links::Links;

pub mod codes;
pub mod jsonl;
pub mod ledger;
pub mod locks;
pub mod ops;
pub mod paths;
pub mod promote;
pub mod prune;
pub(crate) mod ready;
pub mod recover;
pub mod scan;
pub mod stage;
pub mod undo;
pub mod validate;

/// Whether upkeep may work for a bot and a pass right now: the person's switches, as the runner knows them.
pub trait Gate: Send + Sync {
    /// `ws.upkeep.enabledFor(botId, passId)`. Called while the state is held.
    fn enabled_for(&self, state: &State, bot_id: Option<&str>, pass_id: Option<&str>) -> bool;
}

/// What staging works on.
pub struct Cx<'a> {
    pub ws: &'a Workspace,
    pub links: &'a Links,
    pub gate: &'a dyn Gate,
    /// The key erased hashes are made with when there is no key file. Empty on every host today.
    pub host_key: &'a str,
}
