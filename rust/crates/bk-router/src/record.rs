//! What the router keeps with a chat and with a turn: the sticky parent of a chat or of a member of a
//! group, the record of a routed turn on its run, the divider a switch leaves, and the decision ledger.
//!
//! Follows router.mjs (`noteParentSwitch`, `recent`, `settle`'s ledger write) and the parts of
//! workspace.mjs that read and write `chat.router`, `chat.members[bot].router` and `run.router`.

use bk_base::{Json, JsonMut, Map, Value, js, json, now_ms};
use bk_core::{
    Turn, Workspace,
    rules::{message_of_run, place_since},
};
use bk_models::{
    decision_savings::{CallOptions, decision_api_cost, decision_call, store_decision_call},
    decisions::write_decision_log,
    pricing::pricer,
};
use bk_state::{Chat, Message, Rows, Run, State};
use bk_talk::model_switch::{Switch, model_switch_message};

use crate::plan::MAX_RECENT;

/// The holder of a sticky parent: the chat itself in a one-bot chat, a member's record in a group or
/// a project's chat.
fn holder<'a>(chat: &'a Chat, bot: Option<&str>) -> Option<&'a Value> {
    match bot {
        None => None,
        Some(bot) => chat.extra.at("members").get(bot),
    }
}

/// What a holder keeps of its sticky parent, or null.
pub fn sticky_of(chat: &Chat, bot: Option<&str>) -> Value {
    match bot {
        None => chat.extra.at("router").clone(),
        Some(_) => holder(chat, bot).map_or(Value::Null, |member| member.at("router").clone()),
    }
}

/// Where the holder's cache boundary is: a chat's compaction mark, nothing for a member.
pub fn boundary_of(chat: &Chat, bot: Option<&str>) -> i64 {
    if bot.is_some() { 0 } else { chat.extra.at("compacted").whole("through").unwrap_or(0) }
}

/// What the holder last showed the person of its route (`routerShown`).
pub fn shown_of(chat: &Chat, bot: Option<&str>) -> Value {
    match bot {
        None => chat.extra.at("routerShown").clone(),
        Some(_) => holder(chat, bot).map_or(Value::Null, |member| member.at("routerShown").clone()),
    }
}

fn member_mut<'a>(chat: &'a mut Chat, bot: &str) -> &'a mut Map {
    let members = chat.extra.object_mut("members");
    let member = members.entry(bot.to_owned()).or_insert_with(|| json!({"seen": 0, "established": false}));
    member.fields()
}

/// Keeps the sticky parent with its holder, or takes it away when there is none.
pub fn store_sticky(state: &mut State, chat: &str, bot: Option<&str>, sticky: Option<Value>) {
    let Some(chat) = state.chat_mut(chat) else { return };
    let fields = match bot {
        None => &mut chat.extra,
        Some(bot) => member_mut(chat, bot),
    };
    match sticky {
        Some(sticky) => fields.put("router", sticky),
        None => fields.drop_field("router"),
    }
}

/// Changes the record of a routed turn: `run.router`, or the record of one speaker in `run.routers`.
/// The first speaker's record is also `run.router`, as in the JavaScript host where they are one object.
pub fn with_record<T>(run: &mut Run, bot: Option<&str>, change: impl FnOnce(&mut Map) -> T) -> Option<T> {
    match bot {
        None => Some(change(run.extra.get_mut("router")?.as_object_mut()?)),
        Some(bot) => {
            let (out, first) = {
                let routers = run.extra.get_mut("routers")?.as_array_mut()?;
                let at = routers.iter().position(|record| record.text("botId") == Some(bot))?;
                let out = change(routers[at].as_object_mut()?);
                (out, (at == 0).then(|| routers[0].clone()))
            };
            if let Some(first) = first {
                run.extra.put("router", first);
            }
            Some(out)
        }
    }
}

/// The record of a routed turn as it is now.
pub fn record_of(run: &Run, bot: Option<&str>) -> Option<Value> {
    match bot {
        None => run.extra.get("router").cloned(),
        Some(bot) => run.extra.list("routers").iter().find(|record| record.text("botId") == Some(bot)).cloned(),
    }
}

/// The few recent lines of a chat that a decision or a worker reads, never the current run's. Only
/// role labels, never a person's name, so personal metadata never crosses to an outside model. Read
/// from the end, so a long history is not: the caller gives a clone of the chat's messages and lets go
/// of the state first, for a page of the history may have to be read.
pub fn recent(messages: &Rows<Message>, run: &str) -> Vec<Value> {
    let mut lines: Vec<Value> = messages
        .iter()
        .rev()
        .filter(|m| {
            (m.role == "user" || m.role == "assistant")
                && m.interim != Some(true)
                && m.run_id.as_deref() != Some(run)
                && m.text.as_deref().is_some_and(|text| !js::trim(text).is_empty())
        })
        .take(MAX_RECENT)
        .map(|m| {
            let text = m.text.clone().unwrap_or_default();
            if m.role == "assistant" {
                return json!({"from": "Assistant", "text": text});
            }
            let from = m.extra.at("from");
            let agent = !bk_core::people::agent_speaker(from.as_object()).is_empty();
            let role = if !agent {
                "User"
            } else if from.text("kind") == Some("bot") {
                "Bot"
            } else {
                "External agent"
            };
            json!({"from": role, "text": text})
        })
        .collect();
    lines.reverse();
    lines
}

/// Where the messages of a run can begin, looked for from the end of the chat: at the run's own message
/// when it has one, else where a message that came before the run began would end.
fn run_from(chat: &Chat, run: Option<&Run>) -> usize {
    match run {
        Some(run) => message_of_run(chat, run).unwrap_or_else(|| place_since(chat, run.time)),
        None => chat.messages.len(),
    }
}

/// The place of the last message of a run that fits: only the messages from the run's own on are looked at.
pub fn last_of_run(chat: &Chat, run: Option<&Run>, fits: impl FnMut(&Message) -> bool) -> Option<usize> {
    let from = run_from(chat, run);
    chat.messages.since(from).rposition(fits).map(|at| from + at)
}

/// The message a turn answers, looked for from where the turn's messages begin.
pub fn turn_message<'a>(chat: &'a Chat, turn: &Turn) -> Option<&'a Message> {
    let first = turn.state().live.first;
    chat.messages.since(first).find(|m| m.role == "user" && m.run_id.as_deref() == Some(turn.run_id.as_str()))
}

/// A divider when a parent moved to another model since the last routed turn the person saw at this
/// level. A first pick and a level the person changed (their own divider says so) make none, and
/// neither does an effort the router tunes per turn.
pub fn note_parent_switch(state: &mut State, chat_id: &str, run: &str, level: &str, catalog: &[Value], choice: &Value, bot: Option<&str>) {
    if !choice.truthy("model") {
        return;
    }
    // The person's message of this run is near the end: it is looked for from there, never through the history.
    let at = if bot.is_some() { None } else { state.chat(chat_id).zip(state.run(run)).and_then(|(chat, run)| message_of_run(chat, run)) };
    let Some(chat) = state.chat_mut(chat_id) else { return };
    let shown = shown_of(chat, bot);
    let mut now = Map::new();
    now.put("model", choice.at("model").clone());
    now.put("provider", choice.at("provider").clone());
    if choice.truthy("reasoningEffort") {
        now.put("reasoningEffort", choice.at("reasoningEffort").clone());
    }
    let record = json!({"level": level, "choice": now});
    match bot {
        None => chat.extra.put("routerShown", record),
        Some(bot) => member_mut(chat, bot).put("routerShown", record),
    }
    let before = shown.at("choice");
    if !before.truthy("model") || shown.text("level") != Some(level) {
        return;
    }
    if before.at("model") == choice.at("model") && before.at("provider") == choice.at("provider") {
        return;
    }
    let Some(mut line) = model_switch_message(before, choice, Switch { catalog, cause: "router", time: None, scope: None, next: false }) else { return };
    if let Some(bot) = bot {
        line.bot_id = Some(bot.to_owned());
    }
    // One-bot chat: just ahead of the person's message that runs on the new model. A speaker of a group or
    // project chat: here, after the speakers before it and just ahead of this speaker's own reply.
    let index = at.unwrap_or(chat.messages.len());
    chat.messages.insert(index, line);
}

/// One decision call, as a line in the log of decision usage and a record in `state.decisionCalls`
/// with its API price and, for a routed turn, its saving. A routed turn with no decision call keeps
/// only its saving, never a log line. Gives the record's id.
pub fn record_decision_usage(ws: &Workspace, entry: &Value, saving: Option<&Value>) -> Option<String> {
    record_decision_usage_in(ws.dir(), &mut ws.write(), entry, saving)
}

/// [`record_decision_usage`] for a caller that holds the state.
pub fn record_decision_usage_in(dir: &std::path::Path, state: &mut State, entry: &Value, saving: Option<&Value>) -> Option<String> {
    let now = now_ms();
    if entry.truthy("model") {
        write_decision_log(Some(&dir.join("spans")), entry, now);
    }
    let price = pricer();
    let call = decision_call(entry, &CallOptions { avoided: None, saving, now, price: &price });
    let stored = store_decision_call(state, call, now);
    stored.text("id").map(str::to_owned)
}

/// A decision call's API price, for the router's saving: zero for no call, none when it is unpriced.
pub fn decision_cost(model: Option<&str>, input: f64, output: f64, reported: Option<f64>) -> Option<f64> {
    match model.filter(|model| !model.is_empty()) {
        None => Some(0.0),
        Some(model) => decision_api_cost(model, input, output, reported, &pricer()),
    }
}
