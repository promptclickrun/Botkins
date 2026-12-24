//! Cache-safe clearing of old tool output, as the Botkins harness does it. Follows
//! `desktop/desktop/providers/botkins/micro-compaction.mjs`.
//!
//! Changing an old tool result on every turn would bust the prompt cache on every turn (a sliding
//! window moves the cache boundary on each request). So clearing is event-driven and happens in one
//! batch, only:
//!   1. when the estimated prompt size crosses a high-water trigger, or
//!   2. when a new turn starts after an idle gap past the prompt cache's time to live, where the
//!      provider's cache is already cold and clearing costs nothing.
//!
//! Once triggered, every eligible old tool result outside the newest few is replaced with a short
//! stub that keeps the tool's name, target, size and any file the full output was saved to. The
//! cleared prefix then stays the same on every later request until the next batch.

use std::sync::LazyLock;

use bk_base::{Json, Value, js};
use regex::Regex;

/// What every stub starts with.
pub const CLEARED_MARKER: &str = "[Micro-compacted ";

/// The thresholds of a sweep.
#[derive(Clone, Debug)]
pub struct MicroCompactOptions {
    /// High-water context token count that triggers a batch while the cache is warm.
    pub trigger_tokens: f64,
    /// Token count a batch clears down to.
    pub target_tokens: f64,
    /// The least a sweep must reclaim to justify one cache rewrite while the cache is warm.
    pub min_savings_tokens: f64,
    /// How many of the newest tool results are always kept whole.
    pub keep_recent_tool_results: usize,
    /// The smallest tool result (characters) that may be cleared.
    pub min_prune_chars: usize,
    /// The smallest superseded duplicate `read` that is cleared even earlier.
    pub min_duplicate_read_chars: usize,
    /// Idle gap after which a standard prompt cache is assumed gone.
    pub short_cache_ttl_ms: f64,
    /// Idle gap for the long (one hour) cache.
    pub long_cache_ttl_ms: f64,
    /// How many tool results must be added between two sweeps of a warm cache.
    pub min_turns_between_warm_sweeps: f64,
}

impl Default for MicroCompactOptions {
    fn default() -> Self {
        Self {
            trigger_tokens: 160_000.0,
            target_tokens: 90_000.0,
            min_savings_tokens: 20_000.0,
            keep_recent_tool_results: 6,
            min_prune_chars: 1_500,
            min_duplicate_read_chars: 600,
            short_cache_ttl_ms: 5.0 * 60.0 * 1000.0,
            long_cache_ttl_ms: 60.0 * 60.0 * 1000.0,
            min_turns_between_warm_sweeps: 12.0,
        }
    }
}

/// Auto-compaction defaults (% of the context window): trigger at 50%, retain a 20% floor whole.
const DEFAULT_TRIGGER_PERCENT: f64 = 50.0;
const DEFAULT_KEEP_PERCENT: f64 = 20.0;

/// The token bounds for a model's window and the person's compaction percentages. Clearing starts a
/// little before full compaction (about 70% of its trigger) and aims down toward the retention floor.
/// `None` for a window that isn't a positive number.
pub fn options_for_window(window: &Value, compaction: &Value) -> Option<MicroCompactOptions> {
    let window = window.as_f64().filter(|window| window.is_finite() && *window > 0.0)?;
    let trigger_pct =
        compaction.number("triggerPercent").filter(|percent| percent.is_finite()).map_or(DEFAULT_TRIGGER_PERCENT, |percent| percent.clamp(25.0, 95.0));
    let keep_pct =
        compaction.number("keepPercent").filter(|percent| percent.is_finite()).map_or(DEFAULT_KEEP_PERCENT, |percent| percent.min(trigger_pct - 10.0).max(5.0));
    let auto_trigger = (window * trigger_pct / 100.0).floor();
    let floor_tokens = (window * keep_pct / 100.0).floor();
    let trigger_tokens = f64::max(32_000.0, f64::min((auto_trigger * 0.7).floor(), f64::max(160_000.0, (auto_trigger * 0.5).floor())));
    let target_tokens = f64::max(16_000.0, f64::min(trigger_tokens - 16_000.0, f64::max(floor_tokens, (trigger_tokens * 0.55).floor())));
    let min_savings_tokens = ((trigger_tokens - target_tokens) * 0.35).floor().clamp(8_000.0, 20_000.0);
    Some(MicroCompactOptions { trigger_tokens, target_tokens, min_savings_tokens, ..MicroCompactOptions::default() })
}

/// A piece of a projected message.
#[derive(Clone, Debug, PartialEq)]
pub enum Block {
    Text(String),
    Image,
    Thinking(String),
    ToolCall { id: String, name: String, arguments: Value },
}

/// Who a projected message is from.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
    ToolResult,
}

/// One message of the conversation as the planner reads it.
#[derive(Clone, Debug, PartialEq)]
pub struct Projected {
    pub role: Role,
    pub content: Vec<Block>,
    pub tool_call_id: String,
    pub tool_name: Option<String>,
    /// The id of the entry the message came from, and whether it is a message entry (tool results are).
    pub entry_id: String,
    pub is_message: bool,
}

fn text_length(content: &[Block]) -> usize {
    content
        .iter()
        .map(|block| match block {
            Block::Text(text) => js::len(text),
            Block::Image => 4_800, // ~1,200 tokens
            _ => 0,
        })
        .sum()
}

fn text_of(content: &[Block]) -> String {
    content.iter().filter_map(|block| if let Block::Text(text) = block { Some(text.as_str()) } else { None }).collect::<Vec<_>>().join("\n")
}

/// Estimates total tokens across the projected messages (characters / 3.5).
pub fn estimate_tokens(entries: &[Projected]) -> f64 {
    let mut chars = 0usize;
    for message in entries {
        if message.role == Role::Assistant {
            for block in &message.content {
                chars += match block {
                    Block::Text(text) | Block::Thinking(text) => js::len(text),
                    Block::ToolCall { name, arguments, .. } => {
                        let none = Value::Object(Default::default());
                        js::len(&js::stringify(if arguments.is_null() { &none } else { arguments })) + js::len(name)
                    }
                    Block::Image => 0,
                };
            }
        } else {
            chars += text_length(&message.content);
        }
    }
    (chars as f64 / 3.5).ceil()
}

static SPILL: LazyLock<Regex> = LazyLock::new(|| {
    // JavaScript's `\s`, and its case-blind match of ASCII letters.
    let space = r"\t\n\x0B\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    Regex::new(&format!(r"[Ff][Uu][Ll][Ll] [Oo][Uu][Tt][Pp][Uu][Tt](?:[{space}]+[Ss][Aa][Vv][Ee][Dd] [Tt][Oo])?:[{space}]*([^{space}\]\)]+)"))
        .expect("a fixed pattern")
});

/// A short hint for a tool call, so the stub stays useful.
fn describe_target(tool: &str, args: &Value, result_text: &str) -> String {
    match tool {
        "read" if args.at("path").is_string() => {
            let path = args.text("path").unwrap_or_default();
            let limited = bk_base::json::truthy(args.at("offset")) || bk_base::json::truthy(args.at("limit"));
            let range = if limited {
                let offset = if args.at("offset").is_null() { "1".to_owned() } else { js::string(args.at("offset")) };
                let limit = if bk_base::json::truthy(args.at("limit")) { format!(", limit={}", js::string(args.at("limit"))) } else { String::new() };
                format!(" (offset={offset}{limit})")
            } else {
                String::new()
            };
            format!("{path}{range}")
        }
        "bash" if args.at("command").is_string() => {
            let command = js::head(&js::one_line(args.text("command").unwrap_or_default()), 90).to_owned();
            match SPILL.captures(result_text) {
                Some(found) => format!("`{command}`, full output at {}", &found[1]),
                None => format!("`{command}`"),
            }
        }
        "grep" | "find" if args.at("pattern").is_string() => {
            let place = args.text("path").map(|path| format!(" in {path}")).unwrap_or_default();
            format!("pattern {}{place}", js::stringify(args.at("pattern")))
        }
        "ls" if args.at("path").is_string() => args.text("path").unwrap_or_default().to_owned(),
        "node_exec" if args.at("command").is_string() => format!("`{}`", js::head(&js::one_line(args.text("command").unwrap_or_default()), 80)),
        _ => String::new(),
    }
}

fn format_stub(tool: &str, target: &str, chars: usize, duplicate: bool) -> String {
    let approx = f64::max(1.0, js::round(chars as f64 / 3.5));
    let detail = if target.is_empty() { String::new() } else { format!(" ({target})") };
    let suffix =
        if duplicate { "Superseded by a newer read of this file." } else { "Re-run the tool or read the saved output file if you need these details again." };
    format!("{CLEARED_MARKER}{tool} output{detail}: ~{} tokens cleared. {suffix}]", js::grouped(approx))
}

/// What clearing one result comes to.
#[derive(Clone, Debug, PartialEq)]
pub struct Draft {
    /// The tool call id of the result.
    pub target_id: String,
    /// The stub that takes its place.
    pub stub: String,
}

/// A batch of results to clear, and why.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Plan {
    pub drafts: Vec<Draft>,
    pub reclaimed_tokens: f64,
    /// `cache_cold` or `threshold`; none when nothing is cleared.
    pub reason: Option<&'static str>,
}

/// A batch of results to clear, or none when no sweep should run now.
pub fn plan(entries: &[Projected], last_usage_tokens: f64, idle_ms: f64, long_cache: bool, turns_since_last_sweep: f64, cfg: &MicroCompactOptions) -> Plan {
    let none = Plan::default();
    if entries.is_empty() {
        return none;
    }
    let ttl = if long_cache { cfg.long_cache_ttl_ms } else { cfg.short_cache_ttl_ms };
    let cache_cold = idle_ms >= ttl;
    let estimated = estimate_tokens(entries);
    // Trust provider usage when present unless it's clearly stale compared to the projected context.
    let current = if last_usage_tokens > 0.0 { last_usage_tokens.max(estimated) } else { estimated };
    let warm_allowed = current >= cfg.trigger_tokens && turns_since_last_sweep >= cfg.min_turns_between_warm_sweeps;
    if !cache_cold && !warm_allowed {
        return none;
    }
    // Each call's arguments by its id, from the assistant messages.
    let mut call_args: std::collections::HashMap<&str, (&str, &Value)> = std::collections::HashMap::new();
    let mut tool_entries: Vec<(usize, &Projected)> = Vec::new();
    for (idx, message) in entries.iter().enumerate() {
        if message.role == Role::Assistant {
            for block in &message.content {
                if let Block::ToolCall { id, name, arguments } = block {
                    call_args.insert(id, (name, arguments));
                }
            }
        } else if message.role == Role::ToolResult && !message.entry_id.is_empty() && message.is_message {
            tool_entries.push((idx, message));
        }
    }
    if tool_entries.len() <= cfg.keep_recent_tool_results {
        return none;
    }
    // The newest results stay whole.
    let prunable = &tool_entries[..tool_entries.len() - cfg.keep_recent_tool_results];
    // The latest read of each file, over all results, so earlier reads of a re-read file are superseded.
    let mut latest_read: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for (idx, item) in &tool_entries {
        if item.tool_name.as_deref() != Some("read") {
            continue;
        }
        if let Some((_, args)) = call_args.get(item.tool_call_id.as_str())
            && let Some(path) = args.text("path").filter(|path| !path.is_empty())
        {
            latest_read.insert(path.to_owned(), *idx);
        }
    }
    struct Candidate<'a> {
        item: &'a Projected,
        tool: String,
        args: Value,
        chars: usize,
        duplicate: bool,
    }
    let mut candidates: Vec<Candidate> = Vec::new();
    for (idx, item) in prunable {
        if text_of(&item.content).starts_with(CLEARED_MARKER) {
            continue;
        }
        let chars = text_length(&item.content);
        let call = call_args.get(item.tool_call_id.as_str());
        let tool = item
            .tool_name
            .clone()
            .filter(|name| !name.is_empty())
            .or_else(|| call.map(|(name, _)| name.to_string()).filter(|name| !name.is_empty()))
            .unwrap_or_else(|| "tool".into());
        let args = call.map_or(Value::Null, |(_, args)| (*args).clone());
        let duplicate = tool == "read" && args.text("path").and_then(|path| latest_read.get(path)).is_some_and(|latest| latest > idx);
        if duplicate && chars >= cfg.min_duplicate_read_chars {
            candidates.push(Candidate { item, tool, args, chars, duplicate: true });
        } else if chars >= cfg.min_prune_chars {
            candidates.push(Candidate { item, tool, args, chars, duplicate: false });
        }
    }
    if candidates.is_empty() {
        return none;
    }
    // Chronological order, so what survives stays one block and cache-friendly.
    let mut drafts = Vec::new();
    let mut reclaimed = 0.0;
    let mut projected = current;
    for candidate in &candidates {
        // On a warm cache keep clearing down to the target, always including superseded duplicate reads.
        if !cache_cold && projected <= cfg.target_tokens && !candidate.duplicate {
            break;
        }
        let target = describe_target(&candidate.tool, &candidate.args, &text_of(&candidate.item.content));
        let stub = format_stub(&candidate.tool, &target, candidate.chars, candidate.duplicate);
        let saved_chars = (candidate.chars as f64 - js::len(&stub) as f64).max(0.0);
        let saved_tokens = (saved_chars / 3.5).floor();
        if saved_tokens <= 50.0 {
            continue;
        }
        drafts.push(Draft { target_id: candidate.item.entry_id.clone(), stub });
        reclaimed += saved_tokens;
        projected = (projected - saved_tokens).max(0.0);
    }
    // On a warm cache, a prefix rewrite is only worth it for a meaningful saving.
    if !cache_cold && reclaimed < cfg.min_savings_tokens {
        return none;
    }
    Plan { drafts, reclaimed_tokens: reclaimed, reason: Some(if cache_cold { "cache_cold" } else { "threshold" }) }
}
