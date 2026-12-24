//! What a tool call of a turn is made in: the speaking bot, the chat and the run, and whether the
//! turn can still act.

use std::sync::Arc;

use bk_base::{Error, Result};
use bk_core::{Turn, Workspace};
use bk_state::{Bot, Chat, Run, State};

pub const ENDED: &str = "This turn is no longer active";

/// The bot, the chat and the run of a turn, as they are now.
pub struct Scene {
    pub bot: Bot,
    pub chat: Chat,
    pub run: Option<Run>,
}

impl Scene {
    /// Reads the scene from the state. Nothing when the speaking bot is gone.
    pub fn of(state: &State, turn: &Turn) -> Option<Self> {
        let bot = state.bot(&turn.speaking()).or_else(|| state.bot(&turn.bot_id))?.clone();
        let chat = turn.see(state, Chat::clone);
        let run = turn.run(state, Run::clone);
        Some(Self { bot, chat, run })
    }
}

/// Whether a tool call made for this turn may still act: the chat's running turn, or a helper still
/// working for the chat (`turnLive`).
pub fn turn_live(ws: &Workspace, turn: &Arc<Turn>) -> bool {
    if ws.active.get(&turn.chat_id).is_some_and(|held| Arc::ptr_eq(&held, turn)) {
        return true;
    }
    let state = turn.state();
    turn.child_id.as_deref().is_some_and(|id| ws.children().is_live(id)) && !state.stopped && !state.ended
}

/// Refuses when the turn has ended, was stopped, has no run, or the host is closing.
pub fn ensure_live(ws: &Workspace, turn: &Arc<Turn>, has_run: bool) -> Result<()> {
    if turn.state().stopped || ws.is_closing() || !has_run || !turn_live(ws, turn) {
        return Err(Error::new(ENDED));
    }
    Ok(())
}

/// Whether the run is for an outside agent, an unattended job, a panel, a routine or a task: it
/// reads the wiki and never writes what every bot reads later.
pub fn unattended(chat: &Chat, run: Option<&Run>, agent: bool) -> bool {
    use bk_base::Json;
    chat.extra.truthy("helper")
        || run.is_some_and(|run| run.panel_id.is_some() || run.extra.truthy("scheduleId") || run.task_id.is_some() || run.workflow_run_id.is_some())
        || agent
}
