//! An outside agent's mark on a message, and what a device may send beside a message.
//!
//! An agent that lives outside Botkins (Muse, say) can reach a bot through the owner's own devices,
//! and without a mark its words would look like the owner's. The whole marker is `{ kind: "agent",
//! agentId, name, role?, about?, source?, emoji?, hostName?, via: "external" }`: no botId, chatId or
//! hostId, and nothing else, so nothing in it may be read as a bot of this workspace or as a person.
//! `via` is written here, never taken from the caller, so a message from outside can never claim it
//! came by teamwork or a task. A bot's own mark (kind "bot") is Botkins' to make, inside the app: a
//! device that sends one gets nothing.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, g, len, own_fields, refusal, text};
use crate::checks::re;
use crate::context::Context;

static AGENT_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^agent_[a-f0-9]{32}$"));
/// The fields of a marker with a limit each, in the order they are written.
const AGENT_LIMITS: [(&str, usize); 6] = [("name", 60), ("role", 80), ("about", 240), ("source", 40), ("emoji", 16), ("hostName", 60)];
/// Control characters, marks that turn text around and characters that take no room: the wide list of
/// the app's shown-text rules, written out again because the link is shared with the phone. Brackets
/// are refused too: they are how a message says who sent it, so a name that held them could be made to
/// look like somebody else's mark. So are `<` and `>`, which would let a name close a quoted
/// conversation and speak outside it.
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    re(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}\[\]<>]")
});

/// The ids already a bot's or a person's here: the owner, `state.bots`, `state.team.members` and `state.team.people`.
fn taken(state: A) -> Vec<String> {
    let mut ids = vec!["owner".to_owned()];
    let ids_of = |list: A| -> Vec<String> {
        crate::access::list(list)
            .map(|items| items.iter().filter_map(|item| g(Some(item), "id").and_then(Value::as_str).map(str::to_owned)).collect())
            .unwrap_or_default()
    };
    ids.extend(ids_of(g(state, "bots")));
    ids.extend(ids_of(g(g(state, "team"), "members")));
    ids.extend(ids_of(g(g(state, "team"), "people")));
    ids
}

/// An outside agent's marker, checked whole, or nothing when it is not one. Nothing is fixed up quietly
/// beyond trimming a field's ends and writing `via`: a field that is too long, holds a second line, a
/// bracket or a character that takes no room, a key the marker does not hold, or an id that is already
/// a bot's or a person's here turns the whole marker away. An optional field with nothing in it is
/// simply left out. Use [`checked_agent_from`] when sending: dropping an agent's mark would turn its
/// words into the owner's.
pub fn agent_from(raw: A, state: A) -> Option<Value> {
    let raw = raw.filter(|raw| raw.is_object())?;
    let id = g(Some(raw), "agentId").and_then(Value::as_str)?;
    if g(Some(raw), "kind").and_then(Value::as_str) != Some("agent") || !AGENT_ID.is_match(id) {
        return None;
    }
    let allowed = |key: &String| matches!(key.as_str(), "kind" | "agentId" | "via") || AGENT_LIMITS.iter().any(|(name, _)| name == key);
    if !raw.as_object()?.keys().all(allowed) || taken(state).iter().any(|taken| taken == id) {
        return None;
    }
    let mut marker = Map::new();
    marker.insert("kind".into(), "agent".into());
    marker.insert("agentId".into(), id.into());
    for (field, limit) in AGENT_LIMITS {
        let value = g(Some(raw), field);
        if value.is_none_or(Value::is_null) {
            continue;
        }
        let value = text(value)?;
        let value = js::trim(value);
        if value.is_empty() {
            continue;
        }
        if len(value) > limit || UNSHOWN.is_match(value) {
            return None;
        }
        marker.insert(field.into(), value.into());
    }
    if !marker.contains_key("name") {
        return None;
    }
    marker.insert("via".into(), "external".into());
    Some(Value::Object(marker))
}

/// Other `from` values are private to Botkins. An agent mark, however, must survive or stop the send.
pub fn checked_agent_from(raw: A, state: A) -> Result<Option<Value>> {
    if g(raw, "kind").and_then(Value::as_str) != Some("agent") {
        return Ok(None);
    }
    match agent_from(raw, state) {
        Some(from) => Ok(Some(from)),
        None => Err(refusal("The agent identity is invalid or its id is already in use. Nothing was sent.")),
    }
}

/// What a device's send options keep. Both the Link and the receiving app check the caller. Author,
/// script and routing grants are the app's alone.
pub fn device_send_options(options: &Value, state: A, context: &Context) -> Result<Map> {
    const APP_ONLY: [&str; 8] = ["from", "agentOrigin", "author", "allowScript", "routerPolicy", "dispatchModel", "hookChain", "handoffFrom"];
    let all = own_fields(options);
    let from = all.get("from");
    let rest: Map = all.iter().filter(|(key, _)| !APP_ONLY.contains(&key.as_str())).map(|(key, value)| (key.clone(), value.clone())).collect();
    if g(from, "kind").and_then(Value::as_str) != Some("agent") {
        return Ok(rest);
    }
    let owner = g(context.principal, "kind").and_then(Value::as_str) == Some("owner");
    if !owner || context.gadget || context.browser || !matches!(context.device_kind, None | Some("phone" | "desktop")) {
        return Err(refusal("Only the owner's phone or computer can send a message from an outside agent."));
    }
    let mut out = rest;
    out.insert("from".into(), checked_agent_from(from, state)?.unwrap_or(Value::Null));
    Ok(out)
}

/// Project launches have no wire sender. Only the host can supply a sender or a pipeline's turn and topic.
pub fn project_prompt_options(options: A) -> Result<Map> {
    let Some(options) = options.filter(|options| options.is_object()) else {
        return Ok(Map::new());
    };
    let all = own_fields(options);
    if g(all.get("from"), "kind").and_then(Value::as_str) == Some("agent") {
        return Err(refusal("A project prompt cannot take an agent identity from its caller."));
    }
    const APP_ONLY: [&str; 6] = ["from", "agentOrigin", "author", "turn", "topic", "handoffFrom"];
    Ok(all.into_iter().filter(|(key, _)| !APP_ONLY.contains(&key.as_str())).collect())
}
