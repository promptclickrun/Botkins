//! The Botkins Router: for each turn of a chat that chose "Router" it picks a model and a plan of
//! work, and the rules for which model delegated work runs on.
//!
//! Follows desktop/desktop/router.mjs, router-sandbox.mjs, orchestration.mjs and
//! orchestration-tools.mjs, and what workspace.mjs does with them.

pub mod dispatch;
pub mod fetch;
pub mod host;
pub mod install;
pub mod legs;
pub mod orchestration;
pub mod pick;
pub mod plan;
pub mod policy;
pub mod pool;
pub mod prepare;
pub mod prompts;
pub mod record;
pub mod sandbox;
pub mod tools;
pub mod trace;
