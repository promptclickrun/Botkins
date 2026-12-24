//! Workflows: triggers, steps, runs and approvals.
//!
//! Follows desktop/desktop/workflows.mjs and the small modules beside it.
mod calls;
pub mod collab;
pub mod credentials;
pub mod engine;
mod exec;
mod external;
pub mod fields;
pub mod graph;
mod jsre;
mod output;
pub mod parts;
pub mod port;
pub mod structured;
mod timers;
mod tools;
mod util;
pub mod webhook;

pub use calls::install;
pub use engine::{Manual, Save, Start, TurnDone, WebhookRequest, WebhookResponse, Workflows};
pub use tools::WorkflowTools;
