//! The person's model plans and keys, as the settings screens and the model pickers see them.
//!
//! It covers each provider's installed and signed-in state, the ways to sign in, its models, how much
//! of a plan is used, and the command-line tools behind them. It follows `desktop/desktop/providers/`
//! and the plan handlers of `runtime.mjs`. [`install`] puts it into a workspace.

pub mod access;
pub mod acp;
pub mod agents;
pub mod around;
pub mod calls;
pub mod cli;
pub mod copilot_cli;
pub mod copilot_runtime;
pub mod files;
pub mod held;
pub mod jobs;
pub mod join;
pub mod net;
pub mod opencode_server;
pub mod plans;
pub mod provider;
pub mod providers;
pub mod registry;
pub mod resolver;
pub mod rpc;
pub mod search;
pub mod signin;
pub mod updates;
pub mod usage;
pub mod versions;

pub use calls::{install, install_with};
pub use plans::{Config, Plans, Uses};
