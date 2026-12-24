//! The local tool server a run of Claude Code is told about (`bridge.open(tools)` in harness/claude.mjs;
//! the server itself is desktop/providers/toolbridge.mjs, which this crate does not port).
//!
//! Claude Code lists the runtime's tools from it and never runs one: a call is always refused,
//! because only Botkins runs tools. The host gives the crate a [`ToolBridge`]; the crate asks it for an
//! [`Endpoint`] when a run has to be told of a request's tools, and closes the endpoint when the run goes.

use std::sync::Arc;

use bk_base::Value;
use futures_util::future::BoxFuture;

use crate::{error::PlanError, tools::ListedTool};

/// The address of a tool server for one request, with its one-time secret.
pub trait Endpoint: Send + Sync {
    /// Where Claude Code reaches the tool server.
    fn url(&self) -> &str;
    /// The headers it sends there (an object): the one-time secret travels in them, never in a command line.
    fn headers(&self) -> &Value;
    /// Ends the address. Said more than once, it ends once.
    fn close(&self);
}

/// Opens tool servers.
pub trait ToolBridge: Send + Sync {
    /// A tool server that lists `tools`.
    fn open<'a>(&'a self, tools: &'a [ListedTool]) -> BoxFuture<'a, Result<Arc<dyn Endpoint>, PlanError>>;
}
