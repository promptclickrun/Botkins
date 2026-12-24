//! Usage totals from recorded runs (`usage.mjs`): `run.usage = { input, output, cacheRead?, cacheWrite?, cost?,
//! aiCredits?, model?, durationMs?, apiCost?, priced?, billing?, speed?, requests? }`, priced by [`crate::pricing`].
//!
//! `apiCost` is what the turn's tokens cost at the provider's public list price, whoever paid, and `billing` who
//! did: "plan", "api", "credits" or "local". `cost` stays the USD really charged (none for a plan or a local
//! model). A run from before pricing has no `apiCost`: it is unpriced, never $0, and its own `cost` is still read.
//!
//! `input` is the input that was neither read from nor written to the prompt cache. A run with `cacheWrite` was
//! counted that way by every provider; older runs counted it differently (some with the cached part inside
//! `input`), so only the newer ones go into the cache hit rate. `cost` is USD. Earlier Copilot runs stored the
//! SDK's non-USD model multiplier in `cost`, so Copilot runs only count toward USD totals when recorded with
//! `aiCredits` ($0.01 per credit).
//!
//! Reports are JSON, in the field order the window and the phone read.

mod days;
mod filters;
mod ledger;
mod report;
mod run;
mod text;
mod tips;
mod total;

pub use days::{Buckets, DAY, RANGE_MAX_MS, RANGE_MIN_MS, Range, day_key, group_key, hour_key, range_buckets, range_field, runs_between, usage_runs};
pub use filters::{BILLING_KINDS, Filters, UsageFilters, bot_id_of, matches};
pub use ledger::{chat_usage, job_usage, turn_row, usage_turns};
pub use report::{CacheAsk, CacheSummary, CacheUsage, ChatCache, ReportOptions, USAGE_GROUPS, USAGE_RANGES, percentile_sorted, usage_report};
pub use run::{
    ContextBreakdown, SOURCE_LABELS, UNKNOWN_HARNESS, billing_of_run, cache_hit_rate, first_prompt_tokens, harness_label, harness_of, model_of, outcome_of,
    provider_of_run, run_api_cost, run_context_breakdown, run_cost, source_of, tool_schema_tokens,
};
pub use text::{CostAsk, CsvAsk, cost_text, decision_line, usage_csv};
pub use tips::{ToolSchema, saving_tips, usd_text};
pub use total::{BillingTotal, Performance, Row, Total, median};
