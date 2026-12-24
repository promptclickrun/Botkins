//! What is known about models and what they cost, and the usage reports made from past runs.
//!
//! Model ids, names and limits ([`model_ids`], [`names`], [`details`]), list prices and billing kinds
//! ([`pricing`]), the Usage screen's report and its CSV ([`usage`], [`usage_export`]), and the
//! upkeep that watches how models behave: prompt-cache windows, the failover of providers, the
//! content filter, and the decision model.
//!
//! Ids and names go by what providers reported, which lives in this process only. Prices come from
//! the table shipped with the app until a refresh finds a fresher one. A run that names a harness
//! the host no longer runs (Pi, Codex, Claude Code, OpenCode, the legacy one, an ACP program) is
//! still read, labelled, summed and priced.

pub mod cache_windows;
pub mod content_filter;
pub mod decision_savings;
pub mod decisions;
pub mod details;
pub mod engines;
pub mod failover;
pub mod model_ids;
pub mod names;
pub mod pricing;
pub mod usage;
pub mod usage_export;
pub mod usage_layout;
mod util;

pub use details::{ReportedLimits, claude_model_id, claude_published, meter_limit, model_details};
pub use engines::{DEFAULT_HARNESS_ENGINE, HARNESS_ENGINE_VALUES, LEGACY_HARNESS_ENGINE, normalize_harness_engine};
pub use model_ids::{Known, alias_family, canonical_model_id, clear_model_aliases, is_family_alias, model_family, note_model_alias, resolve_alias};
pub use names::{friendly_model, friendly_name};
pub use pricing::*;
