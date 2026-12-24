//! What the importer needs of the rest of the host to read mail and calendar: the tools of the Mac, of the MCP servers and of
//! Composio, and what the bot's tool policy says of each. Follows the part of `discoverConnectorTools` that calls `ws.mac`, `ws.mcpApps`
//! and `ws.policyFor`.
//!
//! Every method does nothing unless the host that owns the tools says otherwise, so a host without them offers no connectors.

use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};

use bk_base::{Result, Value};
use bk_core::BoxFuture;

use crate::connectors::ConnectorTool;

/// One read of mail or calendar, as the tools see the turn it runs in: a chat and a run of its own that the person never sees, which
/// shows no views and no cards, and which the importer ends when the import is cancelled.
#[derive(Clone, Debug)]
pub struct Scan {
    pub run_id: String,
    pub chat_id: String,
    /// Set when the import is cancelled: the tools stop at once.
    pub stopped: Arc<AtomicBool>,
    /// Set when the scan is over.
    pub ended: Arc<AtomicBool>,
}

impl Scan {
    /// Whether the import was stopped.
    pub fn is_stopped(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }
}

/// The host's tools for reading mail and calendar.
pub trait Sources: Send + Sync {
    /// Called when a scan starts, so that the tools can find its turn live. What it returns is dropped when the scan ends.
    fn begin(&self, _scan: &Scan) -> Box<dyn Send> {
        Box::new(())
    }

    /// The tools of the Mac that read (mail only is used).
    fn mac_tools(&self, _bot_id: &str, _scan: &Scan) -> Vec<ConnectorTool> {
        Vec::new()
    }

    /// The MCP servers of the computer, when the host has them (`integrations.servers`). Nothing means: use `mcpServers` of the state.
    fn servers(&self) -> Option<Vec<Value>> {
        None
    }

    /// What the bot's and the computer's policy make of an MCP server: "off" keeps it out of a background scan.
    fn server_setting(&self, _bot_id: &str, _server: &str) -> String {
        String::new()
    }

    /// The read-only tools of the MCP servers that `allow_server` lets this scan use.
    fn mcp_tools(&self, _bot_id: &str, _scan: &Scan, _allow_server: Arc<dyn Fn(&Value) -> bool + Send + Sync>) -> BoxFuture<Result<Vec<ConnectorTool>>> {
        Box::pin(async { Ok(Vec::new()) })
    }

    /// "always", "deferred", "ask" or "never" for a tool, as the bot's policy has it.
    fn policy(&self, _bot_id: &str, _scan: &Scan, _tool: &ConnectorTool) -> String {
        "always".into()
    }
}

/// A host with no tools for mail and calendar.
pub struct NoSources;

impl Sources for NoSources {}
