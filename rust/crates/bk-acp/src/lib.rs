//! The programs that speak the Agent Client Protocol (https://agentclientprotocol.com) and are model
//! providers: Grok, Kiro, Antigravity and fx. Each keeps its own sign-in, models and sessions.
//! Follows `providers/acp/index.mjs`; the table of the programs is [`bk_plans::acp`].
//!
//! The workspace process asks [`providers`] for their accounts and models. The harness process runs
//! their conversations with [`agents`].
// A failure carries its sentence, code and data: it is `bk_next`'s one error of every call.
#![allow(clippy::result_large_err)]

mod agent;
mod client;
mod provider;
mod session;

pub use agent::{AgentOptions, agents};
pub use provider::{ProviderOptions, providers};
