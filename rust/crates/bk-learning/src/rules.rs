//! The learning policy's write rules ("learning-policy-v1"): how one write is checked and decided
//! against the record, field by field, without touching a disk or a clock.
//!
//! Follows `link/learning-rules.mjs`, which the phone's mock backend shares byte for byte.
//!
//! A write names the revision it was made against. It applies when every field it touches is
//! unchanged since then, so an edit made offline still lands when nothing it touches moved, and
//! never overrides a newer choice made on another device.

use bk_base::{
    Error, Json, Map, Result, Value, js,
    json::{self, json},
};

/// The version of the record on disk.
pub const POLICY_VERSION: i64 = 1;
/// The states of consent a record can be in.
pub const CONSENT_STATES: [&str; 5] = ["unset", "skipped", "yes", "no", "legacy"];
/// What a setup answer can be; "skipped" is the reference contract's spelling of "skip".
pub const SETUP_ANSWERS: [&str; 4] = ["yes", "no", "skip", "skipped"];
/// How many request ids a record keeps.
pub const REQUESTS_MAX: usize = 200;
const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// Whether a bot id is well formed (`/^[\w-]{1,80}$/`).
pub fn bot_id_ok(id: &str) -> bool {
    bk_memory::guard::is_bot_id(id)
}

/// A whole number from 0 up to the largest a JavaScript number holds exactly.
pub fn int_ok(value: &Value) -> bool {
    json::whole(value).is_some_and(|number| (0..=MAX_SAFE).contains(&number))
}

fn request_id_ok(id: &str) -> bool {
    let count = id.chars().count();
    (1..=200).contains(&count) && id.chars().all(|c| !js::is_space(c) && c as u32 >= 0x20 && c as u32 != 0x7f)
}

/// The effective host switch of a record: consent "yes", or "legacy" that was on.
pub fn host_allows(record: &Value) -> bool {
    let consent = record.at("consent");
    consent.text("state") == Some("yes") || (consent.text("state") == Some("legacy") && consent.yes("legacyOn"))
}

/// Only the owner's own agents learn; an agent a member made is never the owner's data.
/// `created_by` is the bot's `createdBy`, absent when the bot has none.
pub fn owner_bot(created_by: Option<&str>) -> bool {
    created_by.unwrap_or("owner") == "owner"
}

/// JSON with keys sorted at every depth, so equal intents compare equal and different nested intents never do.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Array(items) => format!("[{}]", items.iter().map(canonical).collect::<Vec<_>>().join(",")),
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            format!("{{{}}}", keys.iter().map(|key| format!("{}:{}", js::quoted(key), canonical(&map[key.as_str()]))).collect::<Vec<_>>().join(","))
        }
        other => js::stringify(other),
    }
}

/// Validates a write, or says why not in plain words.
pub fn validate_change(change: &Value) -> Result<()> {
    let Some(map) = change.as_object() else { return Err(Error::new("Give what to change.")) };
    for key in map.keys() {
        if !["requestId", "expectedRevision", "setup", "botId", "learn", "showUpdates", "agent"].contains(&key.as_str()) {
            return Err(Error::new(format!("Unknown learning setting: {key}")));
        }
    }
    if !change.text("requestId").is_some_and(request_id_ok) {
        return Err(Error::new("Give a request id (1 to 200 characters, no spaces)."));
    }
    if !int_ok(change.at("expectedRevision")) {
        return Err(Error::new("Give expectedRevision: the revision this change was made against."));
    }
    if change.has("setup") && !change.text("setup").is_some_and(|setup| SETUP_ANSWERS.contains(&setup)) {
        return Err(Error::new("Answer yes, no or skip."));
    }
    if change.has("botId") && (!change.has("setup") || !change.text("botId").is_some_and(bot_id_ok)) {
        return Err(Error::new("botId names the first agent of a setup answer."));
    }
    for key in ["learn", "showUpdates"] {
        if change.has(key) && change.flag(key).is_none() {
            return Err(Error::new("Choose on or off."));
        }
    }
    if change.has("agent") {
        let agent = change.at("agent");
        let shaped = agent.as_object().is_some_and(|map| map.keys().all(|key| key == "botId" || key == "on"));
        if !shaped || !agent.text("botId").is_some_and(bot_id_ok) || agent.flag("on").is_none() {
            return Err(Error::new("agent is { botId, on }."));
        }
    }
    let named: Vec<&str> = ["setup", "learn", "showUpdates", "agent"].into_iter().filter(|key| change.has(key)).collect();
    if named.is_empty() {
        return Err(Error::new("Give what to change: setup, learn, showUpdates or agent."));
    }
    if change.has("setup") && named.len() > 1 {
        return Err(Error::new("A setup answer is sent on its own."));
    }
    Ok(())
}

/// When a field last changed: its recorded revision, else the record's floor (unknown history), else 0.
pub fn last_change(record: &Value, field: &str) -> i64 {
    let recorded = record.at("fields").at(field);
    if !recorded.is_null() { json::whole(recorded).unwrap_or(0) } else { json::whole(record.at("floor")).unwrap_or(0) }
}

/// A record's per-field revisions, read strictly: none when present and not `{ name: whole number }`.
/// `raw` is none when the record has no `fields`.
pub fn normalize_fields(raw: Option<&Value>) -> Option<Map> {
    let Some(raw) = raw else { return Some(Map::new()) };
    let map = raw.as_object()?;
    for (name, revision) in map {
        let named = name == "consent" || name == "showUpdates" || name.strip_prefix("agent:").is_some_and(bot_id_ok);
        if !named || !int_ok(revision) {
            return None;
        }
    }
    Some(map.clone())
}

/// What deciding a write came to.
#[derive(Clone, Debug, PartialEq)]
pub enum Decision {
    /// The same request was applied (its id is still kept).
    Retry { revision: i64 },
    /// Setup was already answered on some device.
    Answered,
    /// A field the write touches changed after `expectedRevision`.
    Conflict { fields: Vec<String> },
    /// Nothing would change.
    Noop,
    /// `next` is the new record (requests and fields included); `changes` lists what changed:
    /// `{ kind: "setup"|"learn"|"showUpdates"|"agent", from?, to, botId? }`.
    Apply { next: Value, changes: Vec<Value> },
}

fn list_of(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

fn strings_of(value: &Value) -> Vec<String> {
    value.as_array().map(|items| items.iter().map(js::string).collect()).unwrap_or_default()
}

/// Decides one write against a record (`{ revision, consent, showUpdates, optedOut, fields, requests }`)
/// and the computer's agents. `bot` answers, for a bot id, whether the bot is the owner's, or none when
/// there is no such bot. Fails for a bad write, an unknown or member's agent, or a request id reused for
/// a different change.
pub fn decide(record: &Value, change: &Value, bot: &dyn Fn(&str) -> Option<bool>) -> Result<Decision> {
    validate_change(change)?;
    let request_id = change.text("requestId").unwrap_or_default();
    let expected = json::whole(change.at("expectedRevision")).unwrap_or(0);
    let mut rest = Map::new();
    for (key, value) in change.as_object().into_iter().flatten() {
        if key != "requestId" && key != "expectedRevision" {
            rest.insert(key.clone(), value.clone());
        }
    }
    if rest.get("setup").and_then(Value::as_str) == Some("skipped") {
        rest.insert("setup".into(), "skip".into());
    }
    let rest = Value::Object(rest);
    let key = canonical(&rest);
    if let Some(seen) = record.list("requests").iter().find(|seen| seen.text("id") == Some(request_id)) {
        if seen.text("hash") != Some(key.as_str()) {
            return Err(Error::new("That request id was already used for a different change."));
        }
        return Ok(Decision::Retry { revision: json::whole(seen.at("revision")).unwrap_or(0) });
    }
    for id in [rest.at("agent").text("botId"), rest.text("botId")].into_iter().flatten() {
        match bot(id) {
            None => return Err(Error::new("Unknown bot")),
            Some(false) => return Err(Error::new("Learning applies only to the owner's agents.")),
            Some(true) => {}
        }
    }
    let state_now = record.at("consent").text("state").unwrap_or_default();
    if rest.has("setup") && state_now != "unset" {
        return Ok(Decision::Answered);
    }

    let mut touched: Vec<String> = Vec::new();
    if rest.has("setup") || rest.has("learn") {
        touched.push("consent".into());
    }
    if rest.text("setup") == Some("yes") && rest.truthy("botId") {
        touched.push(format!("agent:{}", rest.text("botId").unwrap_or_default()));
    }
    if rest.has("showUpdates") {
        touched.push("showUpdates".into());
    }
    if rest.has("agent") {
        touched.push(format!("agent:{}", rest.at("agent").text("botId").unwrap_or_default()));
    }
    let moved: Vec<String> = touched.into_iter().filter(|field| last_change(record, field) > expected).collect();
    let revision = json::whole(record.at("revision")).unwrap_or(0);
    if expected > revision || !moved.is_empty() {
        return Ok(Decision::Conflict { fields: moved });
    }

    let mut next = record.clone();
    let mut opted_out = strings_of(record.at("optedOut"));
    let mut fields = record.object("fields").cloned().unwrap_or_default();
    let mut requests = list_of(record.at("requests"));
    let mut consent = record.at("consent").as_object().cloned().unwrap_or_default();
    let mut changes: Vec<(Value, String)> = Vec::new();
    let new_revision = revision + 1;
    let record_state = || record.at("consent").at("state").clone();

    if let Some(setup) = rest.text("setup") {
        let state = if setup == "skip" { "skipped" } else { setup };
        consent = Map::new();
        consent.insert("state".into(), state.into());
        consent.insert("source".into(), "setup".into());
        let mut item = Map::new();
        item.insert("kind".into(), "setup".into());
        item.insert("from".into(), record_state());
        item.insert("to".into(), state.into());
        if rest.truthy("botId") {
            item.insert("botId".into(), rest.at("botId").clone());
        }
        changes.push((Value::Object(item), "consent".into()));
        // Yes applies to the first agent too: an earlier opt-out of that agent is cleared.
        if let Some(id) = rest.filled("botId")
            && state == "yes"
            && opted_out.iter().any(|out| out == id)
        {
            opted_out.retain(|out| out != id);
            changes.push((json!({"kind": "agent", "botId": id, "to": true, "silent": true}), format!("agent:{id}")));
        }
    }
    if let Some(learn) = rest.flag("learn") {
        let state = if learn { "yes" } else { "no" };
        if state_now != state {
            consent = Map::new();
            consent.insert("state".into(), state.into());
            consent.insert("source".into(), "settings".into());
            changes.push((json!({"kind": "learn", "from": record_state(), "to": state}), "consent".into()));
        }
    }
    if let Some(show) = rest.flag("showUpdates")
        && record.flag("showUpdates") != Some(show)
    {
        next["showUpdates"] = show.into();
        changes.push((json!({"kind": "showUpdates", "to": show}), "showUpdates".into()));
    }
    if rest.has("agent") {
        let id = rest.at("agent").text("botId").unwrap_or_default().to_owned();
        let on = rest.at("agent").yes("on");
        if strings_of(record.at("optedOut")).contains(&id) == on {
            if on {
                opted_out.retain(|out| *out != id);
            } else {
                opted_out.push(id.clone());
                opted_out.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
            }
            changes.push((json!({"kind": "agent", "botId": id, "to": on}), format!("agent:{id}")));
        }
    }
    if changes.is_empty() {
        return Ok(Decision::Noop);
    }
    next["revision"] = new_revision.into();
    next["consent"] = Value::Object(consent);
    next["optedOut"] = opted_out.into_iter().map(Value::from).collect();
    for (_, field) in &changes {
        fields.insert(field.clone(), new_revision.into());
    }
    next["fields"] = Value::Object(fields);
    requests.push(json!({"id": request_id, "hash": key, "revision": new_revision}));
    if requests.len() > REQUESTS_MAX {
        requests.drain(..requests.len() - REQUESTS_MAX);
    }
    next["requests"] = Value::Array(requests);
    Ok(Decision::Apply { next, changes: changes.into_iter().map(|(item, _)| item).collect() })
}
