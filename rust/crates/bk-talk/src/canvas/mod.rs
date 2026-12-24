//! Chat canvas helpers: reasoning, usage, context, todos, background helpers, attachments, fork
//! context and the plain-language work summary. Follows desktop/canvas.mjs.
//!
//! [`record_canvas`] records a session's canvas events into the run, the chat and the live turn.

mod transcripts;
mod usage;

use bk_base::{Json, JsonMut, Value, js, json::number, now_ms};
use bk_state::{Chat, Run};

pub use self::transcripts::*;
use crate::{
    activity::{associate_helper, helper_id},
    activity_model::is_step_covered_by_rail,
    live::{Live, ThinkingBlock},
    reasoning_preview::{Thought, reasoning_preview},
    tool_schema_size::{Overhead, resolve_context_breakdown},
    util::{Fields, items_mut},
};

/// Reasoning kept per run, in characters.
pub const REASONING_CAP: usize = 20000;
/// Attachments in one message.
pub const MAX_ATTACHMENTS: usize = 10;

fn reasoning_size(run: &Run) -> usize {
    run.extra.list("reasoning").iter().map(|entry| entry.text("text").map_or(0, js::len)).sum()
}

/// Notes that the run changed in a way worth sending. Changing a run field replaces its whole summary on
/// the wire, so a fast stream is sampled at the draft checkpoint cadence, but quiet evidence is cleared
/// at once.
pub fn record_progress(live: &mut Live, streaming: bool) {
    let now = now_ms();
    if streaming && !live.live_check && live.last_progress_at.is_some_and(|last| now - last < 2000) {
        return;
    }
    live.last_progress_at = Some(now);
    live.live_check = false;
}

/// Activity and the rail read the opening, while the rolling preview needs the end. For an oversized
/// block, a chunk from the middle goes so later deltas can append.
fn live_block_text(text: &str) -> String {
    if js::len(text) <= REASONING_CAP {
        return text.to_owned();
    }
    let start = js::head(text, 1000);
    let tail = js::tail(text, REASONING_CAP / 2);
    // `tail.slice(0, 1000).search(/\s/)`, and -1 when there is none.
    let boundary = js::head(tail, 1000).chars().position(js::is_space).map(|at| js::len(&js::head(tail, 1000).chars().take(at).collect::<String>()));
    let from = boundary.map_or(0, |at| at + 1);
    format!("{start}\n\n… {}", js::slice(tail, from, usize::MAX))
}

/// A final block can replace its deltas. The preview from just before it is kept.
fn preview_thought(live: &mut Live, id: &str, text: &str, delta: bool) {
    let previous = live.thinking_block.as_ref();
    let same_speaker = previous.map(|block| &block.bot_id) == Some(&live.speaker) || (previous.is_none() && live.speaker.is_none());
    if live.thinking.is_empty() || !same_speaker || previous.map(|block| block.id.as_str()) != Some(id) {
        live.thinking_block = Some(ThinkingBlock {
            id: id.to_owned(),
            bot_id: live.speaker.clone(),
            before: if same_speaker { live.thinking.clone() } else { String::new() },
            started: now_ms(),
            ..ThinkingBlock::default()
        });
    }
    let Some(block) = live.thinking_block.as_mut() else { return };
    block.text = live_block_text(&if delta { format!("{}{}", block.text, text) } else { text.to_owned() });
    live.thinking = reasoning_preview(&[Thought { text: &block.before, bot_id: None }, Thought { text: &block.text, bot_id: block.bot_id.as_deref() }], None);
}

/// Projects the current block without changing the saved history: the run's reasoning, with the live
/// block's text in place of the saved one when the saved one has no room for all of it.
pub fn live_reasoning(run: &Run, live: &Live) -> Vec<Value> {
    let saved = run.extra.list("reasoning");
    let Some(block) = live.thinking_block.as_ref().filter(|block| block.overflow && !live.thinking.is_empty() && block.bot_id == live.speaker) else {
        return saved.to_vec();
    };
    let mut out: Vec<Value> = saved.iter().filter(|entry| entry.text("id") != Some(block.id.as_str())).cloned().collect();
    out.push(
        Fields::new()
            .put("id", block.id.clone())
            .put("text", block.text.clone())
            .maybe("botId", block.bot_id.clone())
            .put("started", block.started)
            .maybe("finished", block.finished)
            .value(),
    );
    out
}

fn has_words(text: &str) -> bool {
    text.chars().any(|c| !js::is_space(c))
}

/// Records canvas events from a session into the run, the chat and the live turn. Gives true when it
/// handled the event.
pub fn record_canvas(run: &mut Run, chat: Option<&mut Chat>, live: Option<&mut Live>, kind: &str, data: &Value, agent_id: Option<&str>) -> bool {
    let agent_id = agent_id.filter(|agent| !agent.is_empty());
    match kind {
        "assistant.reasoning_delta" | "assistant.reasoning" => record_reasoning(run, live, kind == "assistant.reasoning_delta", data, agent_id),
        "assistant.intent" => {
            let none = Live::default();
            let helper = agent_id.and_then(|agent| helper_id(run, live.as_deref().unwrap_or(&none), agent));
            let at = helper.and_then(|id| run.extra.list("agents").iter().position(|each| each.text("id") == Some(id.as_str())));
            let (Some(at), true) = (at, data.truthy("intent")) else { return false };
            let intent = js::string(data.at("intent"));
            if let Some(agent) = run.extra.list_mut("agents").get_mut(at) {
                agent.put("intent", js::head(&intent, 4000));
            }
            true
        }
        "assistant.usage" => usage::record_usage(run, chat.as_deref(), data, agent_id),
        "session.usage_info" => {
            let Some(chat) = chat else { return false };
            if agent_id.is_some() || !data.truthy("tokenLimit") {
                return false;
            }
            record_usage_info(run, chat, live.as_deref(), data);
            true
        }
        "subagent.started" => record_subagent_started(run, live, data, agent_id),
        "subagent.completed" | "subagent.failed" => record_subagent_ended(run, kind == "subagent.failed", data),
        _ => false,
    }
}

fn record_reasoning(run: &mut Run, mut live: Option<&mut Live>, delta: bool, data: &Value, agent_id: Option<&str>) -> bool {
    if agent_id.is_some() || !data.truthy("reasoningId") {
        return false;
    }
    let bot_id = live.as_ref().and_then(|live| live.speaker.clone());
    let bot_id = bot_id.as_deref().filter(|bot| !bot.is_empty());
    // Group members use separate sessions, but share one set of activity keys.
    let id: Value = match bot_id {
        Some(bot) => format!("{bot}:{}", js::string(data.at("reasoningId"))).into(),
        None => data.at("reasoningId").clone(),
    };
    let id_text = js::string(&id);
    let text = if delta { data.text("deltaContent") } else { data.text("content") };
    let has_text = text.is_some_and(|text| if delta { !text.is_empty() } else { has_words(text) });
    let text = text.unwrap_or_default();
    if let (Some(live), true) = (live.as_deref_mut(), has_text) {
        let before = live.thinking.clone();
        preview_thought(live, &id_text, text, delta);
        if if delta { has_words(text) } else { before != live.thinking } {
            record_progress(live, delta);
        }
    }
    let same = |entry: &Value| entry.at("id") == &id && entry.text("botId") == bot_id;
    let mut at = run.extra.list_mut("reasoning").iter().position(same);
    let room = REASONING_CAP as i64 - reasoning_size(run) as i64;
    let entry_length = |run: &Run, at: Option<usize>| at.and_then(|at| run.extra.list("reasoning").get(at)).and_then(|entry| entry.text("text")).map(js::len);
    if let Some(block) = live.and_then(|live| live.thinking_block.as_mut()).filter(|block| block.id == id_text) {
        if has_text {
            block.overflow = js::len(text) as i64 > room + if delta { 0 } else { entry_length(run, at).unwrap_or(0) as i64 };
        }
        if !delta {
            block.finished = Some(now_ms());
        }
    }
    if at.is_none() {
        // Close the previous block: a new reasoning id means the model moved on.
        let now = now_ms();
        for entry in run.extra.list_mut("reasoning") {
            if entry.at("finished").is_null() {
                entry.put("finished", now);
            }
        }
        if room <= 0 || !has_text {
            return true;
        }
        let entry = Fields::new().put("id", id.clone()).maybe("botId", bot_id.map(str::to_owned)).put("text", "").put("started", now).value();
        let list = run.extra.list_mut("reasoning");
        list.push(entry);
        at = Some(list.len() - 1);
    }
    let Some(entry) = at.and_then(|at| run.extra.list_mut("reasoning").get_mut(at)) else { return true };
    let held = entry.text("text").unwrap_or_default().to_owned();
    if delta {
        if has_text && room > 0 {
            entry.put("text", format!("{held}{}", js::head(text, room as usize)));
        }
    } else {
        if has_text {
            entry.put("text", js::head(text, (room + js::len(&held) as i64).max(0) as usize));
        }
        entry.put("finished", now_ms());
    }
    true
}

fn record_usage_info(run: &mut Run, chat: &mut Chat, live: Option<&Live>, data: &Value) {
    // The window's makeup, for the context details popup.
    let n = |key: &str| data.number(key).filter(|value| value.is_finite() && *value >= 0.0);
    let count = |key: &str| data.at(key).as_f64().filter(|value| value.fract() == 0.0 && *value >= 0.0);
    let current = n("currentTokens").unwrap_or(0.0);
    let (raw_system, raw_tools, raw_subagents, raw_conversation) =
        (n("systemTokens"), n("toolDefinitionsTokens"), n("subagentDefinitionsTokens"), n("conversationTokens"));
    let cache = [data.at("cache"), chat.extra.at("context").at("cache"), live.and_then(|live| live.cache_state.as_ref()).unwrap_or(&Value::Null)]
        .into_iter()
        .find(|value| !value.is_null())
        .cloned();
    let context = Fields::new()
        .put("current", number(current))
        .put("limit", data.at("tokenLimit").clone())
        .maybe("system", raw_system.map(number))
        .maybe("tools", raw_tools.map(number))
        .maybe("subagents", raw_subagents.map(number))
        .maybe("conversation", raw_conversation.map(number))
        .maybe("toolCount", count("toolCount").map(|_| data.at("toolCount").clone()))
        .maybe("subagentCount", count("subagentCount").map(|_| data.at("subagentCount").clone()))
        .maybe("messages", n("messagesLength").map(|_| data.at("messagesLength").clone()))
        .maybe("cache", cache.filter(bk_base::json::truthy))
        .put("updatedAt", now_ms())
        .value();
    chat.extra.put("context", context);
    // Persists the 4-part context snapshot on the active run whenever a 4-part breakdown is reported
    // (non-negative integers clamped to match the context budget's math).
    let Some(subagents) = raw_subagents else { return };
    if raw_system.is_none() && raw_tools.is_none() && raw_conversation.is_none() && current <= 0.0 {
        return;
    }
    let total = if current > 0.0 {
        js::round(current)
    } else {
        js::round(raw_system.unwrap_or(0.0) + raw_tools.unwrap_or(0.0) + subagents + raw_conversation.unwrap_or(0.0))
    };
    if total > 0.0 {
        let resolved = resolve_context_breakdown(Overhead {
            current_tokens: total,
            system: raw_system.unwrap_or(0.0),
            tools: raw_tools.unwrap_or(0.0),
            subagents,
            ..Overhead::default()
        });
        run.extra.put(
            "contextBreakdown",
            Fields::new()
                .put("system", resolved.system)
                .put("tools", resolved.tools)
                .put("subagents", resolved.subagents)
                .put("conversation", resolved.conversation)
                .value(),
        );
    }
}

fn record_subagent_started(run: &mut Run, live: Option<&mut Live>, data: &Value, agent_id: Option<&str>) -> bool {
    let Some(tool_call_id) = data.text("toolCallId").filter(|id| !id.is_empty()) else { return false };
    run.extra.list_mut("agents");
    let instance = if data.at("instanceId").is_null() { agent_id } else { data.text("instanceId") };
    let mut scratch = Live::default();
    associate_helper(run, live.unwrap_or(&mut scratch), instance.unwrap_or_default(), tool_call_id);
    if run.extra.list("agents").iter().any(|agent| agent.text("id") == Some(tool_call_id)) {
        return true;
    }
    let mut prompt = data.at("prompt").clone();
    if !bk_base::json::truthy(&prompt) {
        // The input can be clipped, and then it is not JSON.
        let input = run.steps.iter().find(|step| step.id == tool_call_id).map(|step| step.input.clone());
        prompt = match input {
            Some(Some(input)) if input.is_empty() => Value::String(input),
            Some(Some(input)) => serde_json::from_str::<Value>(&input).map_or(prompt, |parsed| parsed.at("prompt").clone()),
            _ => Value::Null,
        };
    }
    let first_truthy = |keys: &[&str]| keys.iter().map(|key| data.at(key)).find(|value| bk_base::json::truthy(value)).cloned();
    let agent = Fields::new()
        .put("id", tool_call_id)
        .maybe("prompt", prompt.as_str().map(|prompt| js::head(prompt, 4000).to_owned()))
        .put("name", first_truthy(&["agentDisplayName", "agentName"]).unwrap_or_else(|| "Helper".into()))
        .maybe("description", data.truthy("agentDescription").then(|| js::head(&js::string(data.at("agentDescription")), 300).to_owned()))
        .put("status", "Running")
        .put("started", now_ms())
        .value();
    run.extra.list_mut("agents").push(agent);
    true
}

fn record_subagent_ended(run: &mut Run, failed: bool, data: &Value) -> bool {
    let wanted = data.at("toolCallId");
    let Some(at) = run.extra.list("agents").iter().position(|agent| agent.at("id") == wanted) else { return false };
    // The person stopped this helper: what the harness reports after that does not change it.
    if run.extra.list("agents")[at].text("status") == Some("Stopped") {
        return true;
    }
    let step_output = run.steps.iter().find(|step| Some(step.id.as_str()) == run.extra.list("agents")[at].text("id")).and_then(|step| step.output.clone());
    let Some(agent) = run.extra.list_mut("agents").get_mut(at) else { return false };
    agent.put("finished", now_ms());
    agent.drop_field("stoppable");
    let said = |key: &str, other: &str| {
        let value = data.at(key);
        js::head(&if bk_base::json::truthy(value) { js::string(value) } else { other.to_owned() }, 500).to_owned()
    };
    if data.truthy("stopped") {
        agent.put("status", "Stopped");
        if agent.at("detail").is_null() {
            agent.put("detail", said("detail", "Stopped"));
        }
    } else if failed {
        agent.put("status", "Failed");
        agent.put("detail", said("error", "Failed"));
    } else {
        agent.put("status", "Done");
        let result = if data.at("result").is_null() { step_output.map(Value::String) } else { Some(data.at("result").clone()) };
        if let Some(result) = result.as_ref().and_then(Value::as_str).filter(|result| !result.is_empty()) {
            agent.put("result", js::head(result, 4000));
        }
        if data.truthy("cancelled") {
            agent.put("detail", "Cancelled");
        }
    }
    true
}

/// A turn's handoffs still open when it ends, or when Botkins starts again after closing mid-turn, were
/// cut off. `now` is when, if known: on a restart it isn't (Botkins may have been closed for hours), so no
/// end is kept.
pub fn close_route(run: &mut Run, now: Option<i64>) {
    for step in items_mut(&mut run.extra, "route") {
        if step.text("status") == Some("running") {
            step.put("status", "stopped");
            if let Some(now) = now {
                step.put("finished", now);
            }
        }
    }
}

/// Closes open reasoning and helpers when a turn ends.
pub fn finish_canvas(run: &mut Run) {
    let now = now_ms();
    if run.extra.at("reasoning").is_array() {
        let list = run.extra.list_mut("reasoning");
        for entry in list.iter_mut() {
            if entry.at("finished").is_null() {
                entry.put("finished", now);
            }
        }
        list.retain(|entry| entry.text("text").is_some_and(|text| !js::trim(text).is_empty()));
    }
    if run.extra.list("reasoning").is_empty() {
        run.extra.drop_field("reasoning");
    }
    // Nothing can be stopped on its own once the reply is over.
    for index in 0..run.steps.len() {
        if run.steps.get(index).is_some_and(|step| step.extra.has("stoppable"))
            && let Some(step) = run.steps.get_mut(index)
        {
            step.extra.drop_field("stoppable");
        }
    }
    close_route(run, Some(now));
    // A helper still running here was cut off by the end of the reply. Nothing says it failed.
    for agent in items_mut(&mut run.extra, "agents") {
        if agent.truthy("childWork") && agent.text("status") == Some("Running") {
            continue;
        }
        agent.drop_field("stoppable");
        if agent.text("status") == Some("Running") {
            agent.put("status", "Stopped");
            agent.put("detail", "Stopped with the reply");
            agent.put("finished", now);
        }
    }
    if !run.steps.is_empty() {
        let summary = {
            let uncovered: Vec<&bk_state::Step> = run.steps.iter().filter(|step| !is_step_covered_by_rail(step, run)).collect();
            work_summary(&uncovered)
        };
        run.summary = (!summary.is_empty()).then_some(summary);
    }
}
