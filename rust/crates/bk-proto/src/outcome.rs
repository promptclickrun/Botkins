//! Local turn diagnostics. The wire shape deliberately cannot hold arbitrary strings
//! (prompts, names, provider IDs, errors, tool data, or reasoning).
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Purpose {
    Decision,
    Discovery,
    Synthesis,
    Verification,
    Compaction,
    Repair,
    Repetition,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Tokens {
    pub fresh: u64,
    pub read: u64,
    pub write: u64,
    pub output: u64,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attempt {
    pub revision: u64,
    pub purpose: Purpose,
    pub start_us: u64,
    pub end_us: u64,
    pub status: Option<u16>,
    pub accepted: bool,
    pub priority: bool,
    pub tokens: Option<Tokens>,
    pub equivalent_usd: Option<f64>,
    pub price_version: Option<u64>,
}

/// Durations on the native send clock. Setup can overlap meter startup.
/// Never add these to total elapsed time or a host-domain timestamp.
#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Setup {
    pub queue_us: u64,
    pub route_us: Option<u64>,
    pub prompt_us: Option<u64>,
    pub history_us: Option<u64>,
    pub restore_us: Option<u64>,
}

#[derive(Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Measurements {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<Setup>,
    /// Attempts settled when a connector's completion check was requested.
    /// The host alone can decide that this checkpoint had sufficient evidence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checked_after: Option<u64>,
    pub attempts: u64,
    pub accepted: u64,
    pub unknown_usage: u64,
    pub unknown_price: u64,
    pub known_usd: f64,
    pub tokens: Tokens,
    pub rows: Vec<Attempt>,
}

impl Measurements {
    /// Keep totals after the detail limit. Price individual requests first,
    /// since two small requests may be cheaper than their combined prompt.
    pub fn merge_totals(&mut self, other: &Self) {
        self.attempts += other.attempts;
        self.accepted += other.accepted;
        self.unknown_usage += other.unknown_usage;
        self.unknown_price += other.unknown_price;
        self.known_usd += other.known_usd;
        self.tokens.fresh += other.tokens.fresh;
        self.tokens.read += other.tokens.read;
        self.tokens.write += other.tokens.write;
        self.tokens.output += other.tokens.output;
    }

    pub fn record(&mut self, row: Attempt) {
        self.attempts += 1;
        self.accepted += u64::from(row.accepted);
        if let Some(t) = row.tokens {
            self.tokens.fresh += t.fresh;
            self.tokens.read += t.read;
            self.tokens.write += t.write;
            self.tokens.output += t.output;
        } else {
            self.unknown_usage += 1;
        }
        if let Some(cost) = row.equivalent_usd {
            self.known_usd += cost;
        } else {
            self.unknown_price += 1;
        }
        if self.rows.len() < 1000 {
            self.rows.push(row);
        }
    }
}
