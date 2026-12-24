//! A routine's run history, as its Runs tab shows it and as `botkins routines runs` prints it (link/routine-runs.mjs).
//!
//! One run's row says how it ended, how long it took, what started it, its model and tokens, and where its result
//! went; the detail adds the script's output and the reply. Pure functions over the state.

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_state::{Chat, Run, State};

/// Says that the computer answers `routineRuns` and `routineRunDetail`.
pub const ROUTINE_RUNS: &str = "routine-runs-v1";
/// The most runs one call lists.
pub const ROUTINE_RUNS_MAX: usize = 500;
/// The longest script output and reply a run's detail carries.
pub const ROUTINE_RUN_TEXT: usize = 12000;

/// A text cut to `limit` UTF-16 units with an ellipsis.
fn clip(text: &str, limit: usize) -> String {
    if js::len(text) > limit { format!("{}…", js::head(text, limit)) } else { text.to_owned() }
}

/// How a run ended, in one word the apps style by: running, completed, quiet (finished with nothing to say),
/// failed, timedOut, stopped or interrupted.
pub fn routine_run_outcome(run: &Run) -> &'static str {
    let ending = run.ending.as_deref();
    if run.status == "Working" {
        "running"
    } else if run.status == "Stopped" || ending == Some("stopped") {
        "stopped"
    } else if run.status == "Interrupted" || ending == Some("interrupted") {
        "interrupted"
    } else if ending == Some("timed-out") || run.extra.at("script").truthy("timedOut") {
        "timedOut"
    } else if run.status == "Needs you" || ending == Some("failed") {
        "failed"
    } else if run.extra.truthy("silent") || run.extra.truthy("noOutput") {
        "quiet"
    } else {
        "completed"
    }
}

/// A routine's own runs: the ones its chat holds for its routine entry, newest first. Reaction turns that never replied stay hidden.
fn runs_of<'a>(state: &'a State, chat: &Chat) -> Vec<&'a Run> {
    let Some(entry) = chat.schedules.iter().flatten().find(|entry| entry.truthy("routine")) else { return Vec::new() };
    state
        .runs()
        .iter()
        .filter(|run| run.chat_id == chat.id && run.extra.at("scheduleId") == entry.at("id") && (!run.extra.truthy("reaction") || run.extra.truthy("revealed")))
        .collect()
}

/// One run as the Runs list shows it.
pub fn routine_run_row(run: &Run) -> Value {
    let usage = run.usage.as_ref();
    let part = |key: &str| usage.map_or(0.0, |usage| usage.get(key).filter(|value| !value.is_null()).map_or(0.0, js::to_number));
    let tokens = if usage.is_some() { part("input") + part("output") + part("cacheRead") + part("cacheWrite") } else { 0.0 };
    let mut row = Map::new();
    row.put("id", run.id.as_str());
    row.put("outcome", routine_run_outcome(run));
    row.put("status", run.status.as_str());
    row.put("trigger", if run.extra.text("trigger") == Some("manual") { "manual" } else { "scheduled" });
    row.put("started", run.time);
    if let Some(finished) = run.finished.filter(|finished| *finished != 0) {
        row.put("finished", finished);
    }
    if let Some(detail) = run.detail.as_deref().filter(|detail| !detail.is_empty()) {
        row.put("detail", clip(detail, 400));
    }
    if let Some(model) = run.model.as_ref().and_then(|model| model.get("model")).filter(|model| bk_base::json::truthy(model)) {
        row.put("model", model.clone());
    }
    if tokens > 0.0 {
        row.put("tokens", bk_base::json::number(tokens));
    }
    if let Some(cost) = usage.and_then(|usage| usage.get("cost")).filter(|cost| cost.as_f64().is_some_and(f64::is_finite)) {
        row.put("cost", cost.clone());
    }
    let script = run.extra.at("script");
    if bk_base::json::truthy(script) {
        let mut shown = Map::new();
        shown.put("exitCode", if script.at("exitCode").is_null() { Value::Null } else { script.at("exitCode").clone() });
        if script.truthy("timedOut") {
            shown.put("timedOut", true);
        }
        row.put("script", Value::Object(shown));
    }
    if let Some(to) = run.extra.at("delivery").at("to").as_str().filter(|to| !to.is_empty()) {
        row.put("delivery", to);
    }
    if !run.steps.is_empty() {
        row.put("steps", run.steps.len());
    }
    Value::Object(row)
}

/// A routine's runs, newest first, up to `limit` (1 to [`ROUTINE_RUNS_MAX`]). Nothing when the chat holds no routine.
pub fn routine_runs(state: &State, chat: &str, limit: &Value) -> Option<Value> {
    let chat = state.chat(chat)?;
    if !chat.schedules.iter().flatten().any(|entry| entry.truthy("routine")) {
        return None;
    }
    let asked = js::to_number(limit).floor();
    let most = if asked.is_nan() || asked == 0.0 { ROUTINE_RUNS_MAX as f64 } else { asked }.clamp(1.0, ROUTINE_RUNS_MAX as f64) as usize;
    let runs = runs_of(state, chat);
    Some(json!({"total": runs.len(), "runs": runs.iter().take(most).map(|run| routine_run_row(run)).collect::<Vec<_>>()}))
}

/// Reads the text of one step the store keeps out of memory, given the run and the step.
pub type StepReader<'a> = dyn Fn(&str, &str) -> Option<String> + 'a;

/// One run in full: its row, the script's output (a script routine) and the reply. `read_step` reads a step's text
/// that the store keeps out of memory, given the run and the step; without it, what the step holds.
pub fn routine_run_detail(state: &State, chat: &str, run: &str, read_step: Option<&StepReader<'_>>) -> Option<Value> {
    let chat = state.chat(chat)?;
    let run = runs_of(state, chat).into_iter().find(|candidate| candidate.id == run)?;
    let step = run.steps.iter().find(|step| step.name.as_deref() == Some("Script"));
    let output = step.and_then(|step| {
        if step.extra.truthy("more")
            && let Some(read) = read_step
        {
            read(&run.id, &step.id)
        } else {
            step.output.clone()
        }
    });
    let reply = chat
        .messages
        .iter()
        .rev()
        .find(|message| message.run_id.as_deref() == Some(run.id.as_str()) && message.role == "assistant" && message.interim != Some(true))
        .and_then(|message| message.text.clone());
    let Value::Object(mut detail) = routine_run_row(run) else { return None };
    if let Some(output) = output {
        detail.put("scriptOutput", clip(&output, ROUTINE_RUN_TEXT));
    }
    if let Some(reply) = reply.filter(|reply| !reply.is_empty()) {
        detail.put("reply", clip(&reply, ROUTINE_RUN_TEXT));
    }
    Some(Value::Object(detail))
}
