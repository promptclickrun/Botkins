//! Where the bot's commands run, and how much of the computer they may take.
//!
//! The commands of the Botkins engine's shell run under a supervisor: a heavy job (a test run, a
//! build, an install) takes a lease that is granted in turn and sized to what the computer has to
//! spare, every process a command starts is counted against it, and none outlives it. The leases are
//! kept in a database beside the workspace, so the engine's shells (their own processes) and the host
//! share one budget. Follows `desktop/desktop/compute/*`.
//!
//! The pieces: [`system`] reads the computer and its processes, [`runner`] decides how heavy a
//! command is and what limits its tools get, [`host::Compute`] keeps the leases, [`supervise`] runs a
//! command under one with the [`guard`] standing between, [`launch`] writes the scripts the engine's
//! shell starts through, [`helper`] is what those scripts run, [`verify`] shares syntax checks, and
//! [`session`] makes and checks the token that ties an engine session's shells to its leases.
//! With the `workspace` feature, [`feature`] puts it in the host.

use std::{future::Future, pin::Pin};

pub mod guard;
pub mod helper;
pub mod host;
pub mod launch;
mod platform;
pub mod runner;
pub mod session;
pub mod supervise;
pub mod system;
pub mod verify;

#[cfg(feature = "workspace")]
pub mod feature;

pub use host::{Claimed, Compute, Lease, Options, Patch, Request, capacity, key, select};
pub use launch::Helper;
pub use supervise::{Outcome, Ran, Supervise, supervise, supervised_run};

/// A future that can be moved between threads.
pub type BoxFuture<T> = Pin<Box<dyn Future<Output = T> + Send>>;
