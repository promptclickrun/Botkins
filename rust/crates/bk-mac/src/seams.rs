//! What the tools of this crate ask of the rest of the host, as small traits that have an answer
//! when the host has no such part.

use std::sync::Arc;

use bk_base::Value;
use bk_core::{Turn, Workspace};

/// What a tool is, for the tool policy (`evaluateToolScopeDecision`).
#[derive(Clone, Debug)]
pub struct ScopedTool {
    pub name: String,
    /// "mac" or "phone".
    pub family: &'static str,
    pub read_only: bool,
}

/// What the tools of a turn ask of the tool policy and of the sends the harness has decided.
pub trait Around: Send + Sync {
    /// Whether a routine's or a Space's scope lets this turn use the tool: nothing when it does, else
    /// the reason, in the words the bot is told.
    fn scope(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _tool: &ScopedTool) -> Result<(), String> {
        Ok(())
    }

    /// Whether the person's own switches (an explicit denial of the tool, the chat's permissions,
    /// the live phone policy) keep this turn from the tool (`isDeniedByTurn`).
    fn denied(&self, _ws: &Arc<Workspace>, _turn: &Arc<Turn>, _tool: &str) -> bool {
        false
    }

    /// The decision made for this exact send before the tool ran (`{ allow, byMode?, ... }`), and not
    /// to be given twice: the tool that runs it takes it. Nothing when nothing was decided.
    fn take_send_decision(&self, _turn: &Arc<Turn>, _tool: &str, _args: &Value) -> Option<bk_core::SendConsent> {
        None
    }
}

/// A host that has nothing to add.
pub struct Nothing;

impl Around for Nothing {}
