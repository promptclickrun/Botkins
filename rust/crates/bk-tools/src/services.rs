//! What this crate needs from parts of the host that other crates own. Each is optional: a host
//! without one behaves as a host without that part, and a feature that has it puts it in with
//! `ws.services.put::<dyn Trait>(...)` (see `Workspace::get`).

use std::sync::Arc;

use bk_base::Value;
pub use bk_core::Prepared;
use bk_core::{Turn, Workspace};
use bk_state::State;

/// Only tools that passed the normal policy enter a proactive check. The same wrapped tool
/// serves direct calls and calls made through the deferred tool bridge.
pub trait SourceTools: Send + Sync {
    fn wrap(&self, state: &State, turn: &Arc<Turn>, tool: bk_core::Tool, shown: &Value) -> Option<bk_core::Tool>;
}

/// The MCP servers' connections and what is known of their tools (desktop/mcp-apps.mjs).
pub trait McpApps: Send + Sync {
    /// A server's tools from its catalog rows (its last good list, connected or not), nothing when
    /// it was never listed. Each is the stored definition: `{ name, title?, description?, inputSchema, ... }`.
    fn known_tools(&self, catalog_id: &str) -> Option<Vec<Value>>;
    /// The bot's configured servers with why each would have no tools in this chat:
    /// `[{ name, family, reason }]`. Nothing for a chat without MCP access.
    fn search_status(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str) -> Vec<Value>;
}

/// Counts for the Permissions screen that other parts keep.
pub trait PermissionCounts: Send + Sync {
    /// How many standing grants to write to someone there are.
    fn recipients(&self, state: &State) -> usize;
    /// How many one-time-code handles there are.
    fn codes(&self, state: &State) -> usize;
}

/// Where a call of a tool inside `tool_call` is shown: the turn's own record of tool steps.
///
/// Without one, a call that goes through `tool_call` leaves no step of its own in the turn.
pub trait InnerEvents: Send + Sync {
    /// A turn begins to find tools on demand: its harness's own records of tool events stop
    /// (the bridge records each inner call itself).
    fn managed(&self, turn: &Arc<Turn>);
    /// An inner call began (`tool.execution_start`) or ended (`tool.execution_complete`). `event` is
    /// `{ type, data: { toolCallId, toolName, arguments?, success?, result?, error?, via: "tool_call" } }`.
    fn event(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, event: Value);
}
