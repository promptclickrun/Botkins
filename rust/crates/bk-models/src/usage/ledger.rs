//! Turns, chats and jobs (`usage.mjs`): the ledger behind `/cost`, the context panel and `botkins usage turns|chat`.

use std::collections::HashMap;

use bk_base::{Json, Map, Value, js, json::number, json::truthy};
use bk_state::{Run, State};

use super::{
    filters::{Filters, matches},
    run::{billing_of_run, cache_hit_rate, extra, harness_of, model_of, run_api_cost, run_cost, usage_of},
    total::Total,
};
use crate::util::{count, round9};

/// One turn as the ledger shows it. `apiCost` null is unpriced.
pub fn turn_row(run: &Run, state: Option<&State>) -> Value {
    let usage = usage_of(run);
    let chat = state.filter(|_| !run.chat_id.is_empty()).and_then(|state| state.chat(&run.chat_id));
    let bot_id = chat.map(|chat| chat.bot_id.as_str()).filter(|id| !id.is_empty()).or(run.bot_id.as_deref()).filter(|id| !id.is_empty());
    let mut out = Map::new();
    out.insert("runId".into(), run.id.as_str().into());
    if !run.chat_id.is_empty() {
        out.insert("chatId".into(), run.chat_id.as_str().into());
    }
    if let Some(title) = chat.and_then(|chat| chat.title.as_deref()) {
        out.insert("title".into(), title.into());
    }
    if let Some(bot_id) = bot_id {
        out.insert("botId".into(), bot_id.into());
    }
    out.insert("time".into(), run.time.into());
    out.insert("model".into(), model_of(run).into());
    out.insert("harness".into(), harness_of(run).into());
    out.insert("billing".into(), billing_of_run(run).into());
    for key in ["input", "output", "cacheRead", "cacheWrite"] {
        out.insert(key.into(), number(count(usage.at(key))));
    }
    out.insert(
        "cacheHitRate".into(),
        if usage.number("cacheWrite").is_some() {
            cache_hit_rate(count(usage.at("input")), count(usage.at("cacheRead")), count(usage.at("cacheWrite"))).map_or(Value::Null, number)
        } else {
            Value::Null
        },
    );
    let requests = count(usage.at("requestCount"));
    out.insert(
        "requests".into(),
        if requests != 0.0 { number(requests) } else { usage.at("requests").as_array().map_or(Value::Null, |rows| rows.len().into()) },
    );
    out.insert("apiCost".into(), run_api_cost(run).map_or(Value::Null, number));
    let cost = run_cost(run);
    out.insert("cost".into(), cost.map_or(Value::Null, number));
    if let Some(credits) = usage.number("aiCredits").filter(|_| cost.is_some()) {
        out.insert("aiCredits".into(), number(credits));
    }
    if truthy(usage.at("speed")) {
        out.insert("speed".into(), usage.at("speed").clone());
    }
    if let Some(saved) = usage.number("cacheSaved").filter(|_| run_api_cost(run).is_some()) {
        out.insert("cacheSaved".into(), number(saved));
    }
    let duration = match run.finished.filter(|finished| *finished >= run.time) {
        Some(finished) => (finished - run.time).into(),
        None => {
            if usage.at("durationMs").is_null() {
                Value::Null
            } else {
                usage.at("durationMs").clone()
            }
        }
    };
    out.insert("durationMs".into(), duration);
    Value::Object(out)
}

/// `Math.max(1, Math.min(500, Math.floor(Number(limit)) || 20))`.
fn limit_of(limit: Option<f64>) -> usize {
    let n = limit.map_or(f64::NAN, f64::floor);
    let n = if n.is_nan() || n == 0.0 { 20.0 } else { n };
    n.clamp(1.0, 500.0) as usize
}

/// The finished turns that report usage, newest first, of one chat or of every chat, at most `limit` (20).
pub fn usage_turns(state: &State, chat_id: Option<&str>, bot_id: Option<&str>, limit: Option<f64>) -> bk_base::Result<Vec<Value>> {
    let mut narrow = Filters::default();
    narrow.chat_id = chat_id;
    narrow.bot_id = bot_id;
    let filters = narrow.check()?;
    let bot_of_chat = bot_of_chat(state);
    let mut runs: Vec<&Run> =
        state.runs().iter().filter(|run| run.usage.is_some() && run.status != "Working" && matches(run, &filters, &bot_of_chat)).collect();
    runs.sort_by_key(|run| std::cmp::Reverse(run.time));
    Ok(runs.into_iter().take(limit_of(limit)).map(|run| turn_row(run, Some(state))).collect())
}

pub(crate) fn bot_of_chat(state: &State) -> HashMap<&str, &str> {
    state.chats().iter().filter(|chat| !chat.bot_id.is_empty()).map(|chat| (chat.id.as_str(), chat.bot_id.as_str())).collect()
}

/// One routed job's usage (Botkins Router): every run that carries the job's policy (`run.routerPolicy.job`),
/// plus the run that began it, each counted once. A subagent's or teammate's requests are on the run that
/// started it, so they count once with it; a task or pipeline stage started from the job is its own run with the
/// same job. `trace` lists each run's level, depth, pattern, models and efforts, and why it was limited or fell
/// back. `estimate` is the summed router estimate against a frontier baseline: it includes judges, reviewers and
/// revisions, can be negative, and is null when any part has no known price. Nothing for a job with no runs.
pub fn job_usage(state: &State, job: &str) -> Option<Value> {
    if job.is_empty() {
        return None;
    }
    let mut runs: Vec<&Run> = state.runs().iter().filter(|run| run.id == job || extra(run, "routerPolicy").text("job") == Some(job)).collect();
    if runs.is_empty() {
        return None;
    }
    runs.sort_by_key(|run| run.time);
    let mut totals = Total::default();
    for run in &runs {
        if run.usage.is_some() {
            totals.add(run);
        }
    }
    let mut estimate = 0.0;
    let mut priced = true;
    let job_decisions: Vec<&Value> =
        state.key("decisionCalls").as_array().map_or(&[][..], Vec::as_slice).iter().filter(|call| call.text("job") == Some(job)).collect();
    let (mut input, mut output) = (0.0, 0.0);
    for call in &job_decisions {
        input += crate::util::or_zero(call.at("input"));
        output += crate::util::or_zero(call.at("output"));
    }
    let decision_api_cost = if job_decisions.iter().all(|call| call.number("apiCost").is_some()) {
        Some(round9(job_decisions.iter().map(|call| call.number("apiCost").unwrap_or(0.0)).sum()))
    } else {
        None
    };
    let mut trace = Vec::new();
    for run in &runs {
        let router = extra(run, "router");
        if truthy(router) {
            match router.at("savedUsd") {
                Value::Null => priced = false,
                saved => estimate += js::to_number(saved),
            }
        }
        let policy = extra(run, "routerPolicy");
        let mut each = Map::new();
        each.insert("runId".into(), run.id.as_str().into());
        if !run.chat_id.is_empty() {
            each.insert("chatId".into(), run.chat_id.as_str().into());
        }
        if let Some(task) = run.task_id.as_deref().filter(|id| !id.is_empty()) {
            each.insert("taskId".into(), task.into());
        }
        if truthy(extra(run, "pipelineStageId")) {
            each.insert("stageId".into(), extra(run, "pipelineStageId").clone());
        }
        each.insert("depth".into(), if policy.at("depth").is_null() { 0.into() } else { policy.at("depth").clone() });
        let level = if router.at("level").is_null() { policy.at("level") } else { router.at("level") };
        each.insert("level".into(), level.clone());
        each.insert("pattern".into(), router.at("pattern").clone());
        if truthy(router.at("parent")) {
            each.insert("parent".into(), router.at("parent").clone());
        }
        if router.at("workers").as_array().is_some_and(|workers| !workers.is_empty()) {
            each.insert("workers".into(), router.at("workers").clone());
        }
        for key in ["reason", "limit", "fallback", "escalated"] {
            if truthy(router.at(key)) {
                each.insert(key.into(), router.at(key).clone());
            }
        }
        let with_router = |list: &Value| -> Vec<Map> {
            list.as_array()
                .map_or(Vec::new(), |list| list.iter().filter(|agent| truthy(agent.at("router"))).filter_map(|agent| agent.as_object().cloned()).collect())
        };
        let agents = with_router(extra(run, "agents"));
        if !agents.is_empty() {
            let children = agents
                .iter()
                .map(|agent| {
                    let mut child = Map::new();
                    if let Some(id) = agent.get("id") {
                        child.insert("id".into(), id.clone());
                    }
                    if let Some(fields) = agent.at("router").as_object() {
                        child.extend(fields.clone());
                    }
                    Value::Object(child)
                })
                .collect();
            each.insert("children".into(), Value::Array(children));
        }
        let teammates = with_router(extra(run, "teamwork"));
        if !teammates.is_empty() {
            let list = teammates
                .iter()
                .map(|agent| {
                    let mut mate = Map::new();
                    for key in ["id", "botId"] {
                        if let Some(value) = agent.get(key) {
                            mate.insert(key.into(), value.clone());
                        }
                    }
                    if let Some(fields) = agent.at("router").as_object() {
                        mate.extend(fields.clone());
                    }
                    Value::Object(mate)
                })
                .collect();
            each.insert("teammates".into(), Value::Array(list));
        }
        trace.push(Value::Object(each));
    }
    // Delegated dispatch decision calls (subagents/teammates) record their own negative decision cost in
    // `state.decisionCalls` with `routedTokens === 0`; fold them into the job estimate once.
    for call in &job_decisions {
        if crate::util::or_zero(call.at("routedTokens")) > 0.0 {
            continue;
        }
        match call.number("savedUsd") {
            Some(saved) => estimate += saved,
            None => priced = false,
        }
    }
    let routed = runs.iter().any(|run| truthy(extra(run, "router")));
    let mut out = Map::new();
    out.insert("job".into(), job.into());
    out.insert("runs".into(), runs.len().into());
    out.insert("totals".into(), super::total::Row { total: totals, ..Default::default() }.to_json());
    out.insert("trace".into(), Value::Array(trace));
    out.insert("decisionCalls".into(), job_decisions.len().into());
    let mut spend = Map::new();
    spend.insert("input".into(), number(input));
    spend.insert("output".into(), number(output));
    spend.insert("apiCost".into(), decision_api_cost.map_or(Value::Null, number));
    out.insert("decisionSpend".into(), Value::Object(spend));
    out.insert(
        "estimate".into(),
        if routed {
            let mut each = Map::new();
            each.insert("estimated".into(), true.into());
            each.insert("savedUsd".into(), if priced { number(round9(estimate)) } else { Value::Null });
            each.insert(
                "note".into(),
                "Estimated against the frontier pool model, including decision, judge, reviewer and revision calls. It can be negative.".into(),
            );
            Value::Object(each)
        } else {
            Value::Null
        },
    );
    Some(Value::Object(out))
}

/// One chat's usage: its totals (each billing kind apart, as `totals.billing`), its newest turn, and its turns
/// newest first. Nothing for a chat that isn't there.
pub fn chat_usage(state: &State, chat_id: &str, limit: Option<f64>) -> Option<Value> {
    let chat = state.chat(chat_id)?;
    let mut runs: Vec<&Run> = state.runs().iter().filter(|run| run.chat_id == chat_id && run.usage.is_some() && run.status != "Working").collect();
    runs.sort_by_key(|run| std::cmp::Reverse(run.time));
    let mut totals = Total::default();
    for run in &runs {
        totals.add(run);
    }
    let mut out = Map::new();
    out.insert("chatId".into(), chat_id.into());
    if let Some(title) = &chat.title {
        out.insert("title".into(), title.as_str().into());
    }
    out.insert("botId".into(), chat.bot_id.as_str().into());
    out.insert("botName".into(), state.bots().iter().find(|bot| bot.id == chat.bot_id).map_or("Deleted bot", |bot| bot.name.as_str()).into());
    out.insert("totals".into(), super::total::Row { total: totals, ..Default::default() }.to_json());
    out.insert("latest".into(), runs.first().map_or(Value::Null, |run| turn_row(run, Some(state))));
    out.insert("turns".into(), Value::Array(runs.iter().take(limit_of(limit)).map(|run| turn_row(run, Some(state))).collect()));
    Some(Value::Object(out))
}
