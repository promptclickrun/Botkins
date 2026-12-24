//! The person's Claude plan, through their own Claude Code.

use std::sync::Arc;

pub mod backlog;
pub mod bridge;
pub mod command;
pub mod disk;
pub mod error;
pub mod finder;
pub mod frames;
pub mod launch;
pub mod outline;
pub mod pool;
pub mod proc;
pub mod references;
pub mod relay;
pub mod reply;
pub mod scratch;
pub mod service;
pub mod size;
pub mod tools;
pub mod turn;
pub mod wire;

/// Where the crate writes what an operator may want to read: one line at a time, never a credential.
pub type Log = Arc<dyn Fn(&str) + Send + Sync>;
