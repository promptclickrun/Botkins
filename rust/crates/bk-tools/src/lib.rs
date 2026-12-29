//! Which tools a bot has in a turn, how it is told of them, and what a turn nobody watches may use.
//!
//! [`install`] puts it in the host: the calls the apps make about tool policy, the [`Policy`](bk_core::Policy)
//! the engine asks, the tool catalog and its search index, and the clean-ups when a bot, a routine or a
//! Space goes. The rest is in parts: `families`, `scope`, `decide` and `background` are the rules (what a
//! tool belongs to, what a turn may use); `search` and `bridge` are `tool_search`, `tool_get` and
//! `tool_call`; `data`, `tools` and `mcp_catalog` keep what is saved; `prepare` sorts a turn's tools.

mod tables;

pub mod background;
pub mod bridge;
pub mod data;
pub mod decide;
pub mod families;
pub mod feature;
mod guidance;
pub mod mcp_catalog;
mod operations;
pub mod prepare;
pub mod scope;
pub mod search;
pub mod services;
pub mod summary;
pub mod tools;
pub mod view;

pub use bk_core::Answer;
pub use feature::{ToolsFeature, install};
