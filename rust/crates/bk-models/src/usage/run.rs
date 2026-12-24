//! What a run says about itself, for the reports (`usage.mjs`): its cost, who paid, the model and
//! the harness it ran on, how it ended and what started it.
//!
//! Runs are `bk_state::Run`: what it types is read from its fields, the rest from `extra`.

use bk_base::{Json, Map, Value, json::truthy};
use bk_state::Run;

use crate::{
    engines::normalize_harness_engine,
    model_ids::{Known, canonical_model_id, is_family_alias, model_family},
    pricing::pricer,
    util::count,
};

/// A run's usage, or an empty one.
pub(crate) fn usage_of(run: &Run) -> &Map {
    static NONE: std::sync::LazyLock<Map> = std::sync::LazyLock::new(Map::new);
    run.usage.as_ref().unwrap_or(&NONE)
}

/// A field a run holds beyond its typed ones, or null.
pub(crate) fn extra<'a>(run: &'a Run, key: &str) -> &'a Value {
    run.extra.at(key)
}

/// `run.model?.provider`, when it is text.
pub fn provider_of_run(run: &Run) -> &str {
    run.model.as_ref().and_then(|model| model.text("provider")).unwrap_or("")
}

/// A run's cost in USD, or nothing when it has none or is a legacy Copilot multiplier value.
pub fn run_cost(run: &Run) -> Option<f64> {
    let usage = run.usage.as_ref()?;
    let cost = usage.number("cost")?;
    // A plan or a local model charges nothing per token; whatever a run of one recorded isn't spend.
    if matches!(usage.text("billing"), Some("plan" | "local")) {
        return None;
    }
    let provider = run.model.as_ref().and_then(|model| model.at("provider").as_str()).filter(|provider| !provider.is_empty());
    let credits = usage.number("aiCredits");
    // Before billing kinds, a plan's turn run by the Copilot harness recorded Copilot's credits as
    // cost though GitHub charged none: only a turn on Copilot's own models has credits.
    if !truthy(usage.at("billing")) && credits.is_some() && provider.is_some_and(|provider| provider != "copilot") {
        return None;
    }
    // A key's turn in the Copilot harness is really charged. Only turns counted by request never held a multiplier.
    let charged = usage.text("billing") == Some("api") && usage.number("requestCount").is_some_and(|count| count > 0.0);
    let copilot = provider == Some("copilot") || (!charged && run.model.as_ref().and_then(|model| model.text("harness")) == Some("copilot"));
    if copilot && credits.is_none() {
        return None;
    }
    Some(cost)
}

/// A run's tokens at API list price in USD, or nothing when unpriced (a model without a price, or a run from before pricing).
pub fn run_api_cost(run: &Run) -> Option<f64> {
    let usage = run.usage.as_ref()?;
    usage.number("apiCost").filter(|_| !usage.no("priced"))
}

/// Who paid for a run: "plan", "api", "credits", "local", or "unknown" for a run from before billing kinds or with no provider.
pub fn billing_of_run(run: &Run) -> &str {
    run.usage.as_ref().and_then(|usage| usage.text("billing")).unwrap_or("unknown")
}

/// Read from cache, as a share of all the input of the runs counted the current way: nothing with none.
pub fn cache_hit_rate(input: f64, cache_read: f64, cache_write: f64) -> Option<f64> {
    let all = input + cache_read + cache_write;
    (all > 0.0).then_some(cache_read / all)
}

/// How a finished turn ended: "failed", "stopped", "interrupted" or "finished".
pub fn outcome_of(run: &Run) -> &'static str {
    let ending = run.ending.as_deref();
    if matches!(ending, Some("failed" | "timed-out")) {
        return "failed";
    }
    if ending == Some("stopped") || run.status.starts_with("Stopped") {
        return "stopped";
    }
    if ending == Some("interrupted") || run.status == "Interrupted" {
        return "interrupted";
    }
    let detail = run.detail.as_deref().is_some_and(|detail| !detail.is_empty()) || truthy(extra(run, "detail"));
    if run.status == "Needs you" && detail {
        return "failed";
    }
    "finished"
}

/// What started a turn: a routine, a task, a workflow, a panel, background upkeep, or a person in a chat.
pub fn source_of(run: &Run) -> &'static str {
    if truthy(extra(run, "upkeep")) {
        return "upkeep";
    }
    // `scheduleId != null`: any value but null or undefined.
    if !extra(run, "scheduleId").is_null() || extra(run, "trigger").as_str() == Some("scheduled") {
        return "routine";
    }
    let set = |field: &Option<String>| field.as_deref().is_some_and(|id| !id.is_empty());
    if set(&run.task_id) || truthy(extra(run, "taskReviewId")) {
        return "task";
    }
    if set(&run.workflow_run_id) {
        return "workflow";
    }
    if set(&run.panel_id) {
        return "panel";
    }
    "chat"
}

pub const SOURCE_LABELS: [(&str, &str); 6] =
    [("chat", "Chats"), ("routine", "Routines"), ("task", "Tasks"), ("workflow", "Workflows"), ("panel", "Panels"), ("upkeep", "Upkeep")];

/// A source's name as people read it.
pub fn source_label(source: &str) -> &'static str {
    SOURCE_LABELS.iter().find(|(id, _)| *id == source).map_or("", |(_, label)| label)
}

/// The parent model's first prompt (input, cache read and cache write), or nothing when not recorded.
pub fn first_prompt_tokens(run: &Run) -> Option<f64> {
    // Workers can report before their parent, even on the same model. `add_request` folds overflow into the
    // last row, which is no longer a single request in that case.
    let usage = run.usage.as_ref()?;
    let rows = usage.at("requests").as_array()?;
    let first = rows.iter().find(|row| !truthy(row.at("agent")))?;
    if !first.is_object() {
        return None;
    }
    let folded = std::ptr::eq(first, rows.last()?) && usage.number("requestCount").is_some_and(|total| total > rows.len() as f64);
    if folded {
        return None;
    }
    let total = count(first.at("input")) + count(first.at("cacheRead")) + count(first.at("cacheWrite"));
    (total > 0.0).then_some(total)
}

/// The estimated tool-schema tokens a run's first request carried in full, or nothing when not recorded.
pub fn tool_schema_tokens(run: &Run) -> Option<f64> {
    extra(run, "toolSchema").number("tokens").filter(|tokens| *tokens >= 0.0)
}

/// A valid 4-part context breakdown snapshot of a run.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ContextBreakdown {
    pub system: f64,
    pub tools: f64,
    pub subagents: f64,
    pub conversation: f64,
    pub total: f64,
}

/// A run's context breakdown, or nothing when absent or empty.
pub fn run_context_breakdown(run: &Run) -> Option<ContextBreakdown> {
    let breakdown = extra(run, "contextBreakdown");
    if !breakdown.is_object() {
        return None;
    }
    let part = |key: &str| breakdown.number(key).filter(|value| *value >= 0.0).map(bk_base::js::round);
    let (system, tools, subagents, conversation) = (part("system")?, part("tools")?, part("subagents")?, part("conversation")?);
    let total = system + tools + subagents + conversation;
    (total > 0.0).then_some(ContextBreakdown { system, tools, subagents, conversation, total })
}

/// The model a run is counted under, one id per model: a family alias a run recorded ("opus", "claude/opus")
/// is read as the model its own requests say answered, else the one the alias stands for now, and a concrete
/// id is written one way ("claude-opus-5.5" becomes "claude-opus-5-5"). Stored runs are never rewritten; they
/// fold together here.
pub fn model_of(run: &Run) -> String {
    let recorded = run.usage.as_ref().and_then(|usage| usage.filled("model")).or_else(|| run.model.as_ref().and_then(|model| model.filled("model")));
    let Some(recorded) = recorded else { return "Unknown".to_owned() };
    let mut resolved = None;
    if is_family_alias(recorded)
        && let Some(rows) = run.usage.as_ref().and_then(|usage| usage.at("requests").as_array())
    {
        let family = model_family(recorded);
        resolved = rows
            .iter()
            .find(|row| row.text("model").is_some_and(|model| !truthy(row.at("agent")) && !is_family_alias(model) && model_family(model) == family))
            .and_then(|row| row.text("model"));
    }
    let table = pricer().table.clone();
    let id = canonical_model_id(recorded, Known { resolved, catalog: None, table: Some(&table) });
    if id.is_empty() { "Unknown".to_owned() } else { id }
}

/// The names Settings gives the runners, and the programs older runs went through. An ACP agent goes by its
/// own name.
const HARNESS_LABELS: [(&str, &str); 11] = [
    ("botkins", "Botkins"),
    ("legacy", "Botkins legacy"),
    ("copilot", "Copilot"),
    ("pi", "Pi"),
    ("claude", "Claude Code"),
    ("codex", "Codex"),
    ("opencode", "OpenCode"),
    ("grok", "Grok"),
    ("kiro", "Kiro"),
    ("antigravity", "Antigravity"),
    ("fx", "fx"),
];

/// A harness id that no run records: the turns whose runner can't be told.
pub const UNKNOWN_HARNESS: &str = "unknown";

/// A harness's name as people read it.
pub fn harness_label(id: &str) -> String {
    if id == UNKNOWN_HARNESS {
        return "Unknown".into();
    }
    let id = normalize_harness_engine(id).unwrap_or(id);
    HARNESS_LABELS.iter().find(|(known, _)| *known == id).map_or_else(|| id.to_owned(), |(_, label)| (*label).to_owned())
}

/// The runner a turn went through. A run records it as `model.harness`; an older one that ran on its own
/// provider's program recorded that program as `model.provider`, and an older turn of a key provider
/// (OpenRouter, Foundry, an OpenAI endpoint) or with no model at all is "unknown".
pub fn harness_of(run: &Run) -> String {
    if let Some(recorded) = run.model.as_ref().and_then(|model| model.filled("harness")) {
        return normalize_harness_engine(recorded).unwrap_or(recorded).to_owned();
    }
    let provider = provider_of_run(run);
    if HARNESS_LABELS.iter().any(|(known, _)| *known == provider) { provider.to_owned() } else { UNKNOWN_HARNESS.to_owned() }
}
