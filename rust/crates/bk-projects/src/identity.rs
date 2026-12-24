//! Who a project prompt is from: the outside-agent marks of a thread or a job
//! (`agentFrom`, `checkedAgentFrom` and `projectPromptOptions` of desktop/link/methods.mjs, and
//! `projectPromptIdentity` of desktop/coordinator.mjs).

use std::sync::LazyLock;

use bk_base::{Error, Json, Map, Result, Value, js};
use bk_state::State;
use regex::Regex;

use crate::rx::pattern;

pattern!(AGENT_ID, r"^agent_[a-f0-9]{32}$");

/// What an agent's mark shows, and how long each part may be.
const AGENT_LIMITS: [(&str, usize); 6] = [("name", 60), ("role", 80), ("about", 240), ("source", 40), ("emoji", 16), ("hostName", 60)];

/// Characters a mark must not show: control and format characters, invisible fillers, tag
/// characters and the brackets that could close a prompt's wrapper.
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}\[\]<>]")
        .unwrap_or_else(|error| panic!("{error}"))
});

/// An outside agent's mark as it may be kept, or nothing when it isn't one: a bot's or a member's
/// id can never be an agent's.
pub fn agent_from(raw: &Value, state: &State) -> Option<Value> {
    let map = raw.as_object()?;
    let id = raw.text("agentId").filter(|id| AGENT_ID.is_match(id));
    if raw.text("kind") != Some("agent") || id.is_none() {
        return None;
    }
    if !map.keys().all(|key| ["kind", "agentId", "via"].contains(&key.as_str()) || AGENT_LIMITS.iter().any(|(name, _)| name == key)) {
        return None;
    }
    let id = id?;
    let team = state.key("team");
    let taken = id == "owner"
        || state.bots().iter().any(|bot| bot.id == id)
        || team.list("members").iter().chain(team.list("people")).any(|each| each.text("id") == Some(id));
    if taken {
        return None;
    }
    let mut marker = Map::new();
    marker.insert("kind".into(), "agent".into());
    marker.insert("agentId".into(), id.into());
    for (field, limit) in AGENT_LIMITS {
        let value = raw.at(field);
        if value.is_null() {
            continue;
        }
        let text = js::trim(value.as_str()?);
        if text.is_empty() {
            continue;
        }
        if js::len(text) > limit || UNSHOWN.is_match(text) {
            return None;
        }
        marker.insert(field.into(), text.into());
    }
    marker.get("name")?;
    marker.insert("via".into(), "external".into());
    Some(Value::Object(marker))
}

/// An agent's mark that must survive or stop the send. Anything else has no mark.
pub fn checked_agent_from(raw: &Value, state: &State) -> Result<Option<Value>> {
    if raw.text("kind") != Some("agent") {
        return Ok(None);
    }
    agent_from(raw, state).map(Some).ok_or_else(|| Error::new("The agent identity is invalid or its id is already in use. Nothing was sent."))
}

/// What a project launch may take from its caller. Only the host can supply a sender or a
/// pipeline's turn and topic.
pub fn project_prompt_options(options: Option<&Value>) -> Result<Value> {
    let Some(map) = options.and_then(Value::as_object) else { return Ok(Value::Object(Map::new())) };
    if map.get("from").is_some_and(|from| from.text("kind") == Some("agent")) {
        return Err(Error::new("A project prompt cannot take an agent identity from its caller."));
    }
    let mut kept = Map::new();
    for (key, value) in map {
        if !["from", "agentOrigin", "author", "turn", "topic", "handoffFrom"].contains(&key.as_str()) {
            kept.insert(key.clone(), value.clone());
        }
    }
    Ok(Value::Object(kept))
}

fn same_origin(a: Option<&Value>, b: Option<&Value>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => a == b || (a.truthy("agentId") && a.at("agentId") == b.at("agentId")),
        _ => false,
    }
}

/// The outside agent a prompt is for, as `{ agentOrigin, from? }`: nothing when it is for none.
/// Saved jobs are checked again before they replay, including older ones with only `from`.
pub fn project_prompt_identity(context: &Value, state: &State) -> Result<Map> {
    let from = context.at("from");
    let direct = context.at("agentOrigin");
    let (origin, is_from) = if !direct.is_null() {
        (direct, false)
    } else if from.text("kind") == Some("agent") {
        (from, true)
    } else {
        return Ok(Map::new());
    };
    let agent_origin = agent_from(origin, state);
    let shown = if is_from { agent_origin.clone() } else { agent_from(from, state) };
    if agent_origin.is_none() || (from.text("kind") == Some("agent") && !same_origin(shown.as_ref(), agent_origin.as_ref())) {
        return Err(Error::new("Invalid external agent identity for this project prompt."));
    }
    let mut out = Map::new();
    out.insert("agentOrigin".into(), agent_origin.unwrap_or(Value::Null));
    if let Some(shown) = shown {
        out.insert("from".into(), shown);
    }
    Ok(out)
}
