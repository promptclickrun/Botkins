//! The contract between the processes of a Botkins host.
//!
//! Each role is a process of its own. The **workspace** has the state and listens on a private Unix
//! socket. The others connect to it and say `hello` first, with the secret of this start: the
//! **link** (the network's edge, where phones come in), the **harness** (the engine, its models and
//! the gateway between them), the **shell** (the desktop app, for its windows and what only an app
//! can do) and the command line. All messages are [`bk_ipc`] envelopes: a request gets one reply,
//! an event is never answered, and an abort stops the request it names.
//!
//! ```text
//!   phones ── HTTP, relay, WebRTC ──► link ────┐
//!   engine, models ◄── gateway ◄── harness ────┤
//!                                              ├── ipc ──► workspace
//!   windows ◄── Electron ◄── shell ────────────┤
//!   botkins-host status, call, stop ── cli ────┘
//! ```
//!
//! What each side may ask is spelled out in the modules: [`edge`], [`session`], [`shell`], [`ctl`].

pub mod ctl;
pub mod edge;
pub mod outcome;
pub mod role;
pub mod session;
pub mod shell;

pub use bk_ipc::{MAX_FRAME, RpcError};

/// Bumped when a message changes shape in a way an older peer cannot read.
pub const PROTOCOL: u32 = 1;
