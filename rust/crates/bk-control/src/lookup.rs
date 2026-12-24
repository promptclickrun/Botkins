//! Things looked up by the words a person typed, and how the command line shows them.
//!
//! Follows the helpers at the top of `controlApi` in `control.mjs` (`bot`, `device`, `botView`,
//! `deviceView`, `relayView`, `pairingView`).

use bk_base::{Json, Result, Value, js, json, time};
use bk_core::Workspace;

use crate::{
    api::{Req, coded, text, view, when, when_set},
    terminal::Terminal,
};

/// The bots as JSON, in the order they are kept.
pub fn bots(ws: &Workspace) -> Vec<Value> {
    ws.read().bots().iter().map(|bot| serde_json::to_value(bot).unwrap_or(Value::Null)).collect()
}

/// Looks `wanted` up by id, then by name (any case) when exactly one has it.
pub fn by_id_or_name<'a>(all: &'a [Value], wanted: &str, noun: &str, list: &str) -> Result<&'a Value> {
    if let Some(found) = all.iter().find(|entry| entry.text("id") == Some(wanted)) {
        return Ok(found);
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = all.iter().filter(|entry| entry.text("name").unwrap_or("").to_lowercase() == lower).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one {noun} is called {wanted}. Use its id (see `{list}`).")));
    }
    named.first().copied().ok_or_else(|| coded("NOT_FOUND", format!("There is no {noun} called {wanted}. See `{list}`.")))
}

/// One of a list by its id, or by its name when exactly one has it: what a person typed is checked first.
pub fn pick_named<'a>(list: &'a [Value], reference: &Value, what: &str, see: &str) -> Result<&'a Value> {
    let wanted = text(reference, 200, &format!("a {what}'s name or id"))?;
    by_id_or_name(list, &wanted, what, see)
}

/// A bot by its id, or by its name when exactly one bot has it.
pub fn bot(ws: &Workspace, reference: &Value) -> Result<Value> {
    let wanted = text(reference, 200, "a bot's name or id")?;
    by_id_or_name(&bots(ws), &wanted, "bot", "botkins bots list").cloned()
}

/// A bot as the command line shows it.
pub fn bot_view(ws: &Workspace, entry: &Value) -> Value {
    let id = entry.text("id").unwrap_or("");
    let (chats, working) = {
        let state = ws.read();
        let mine = state.chats().iter().filter(|chat| chat.bot_id == id);
        let chats = mine.clone().filter(|chat| !crate::api::truth(&chat.field("temporary"))).count();
        let ids: Vec<String> = mine.map(|chat| chat.id.clone()).collect();
        (chats, ids)
    };
    let working = working.iter().any(|chat| ws.active.has(chat));
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("role", Some(entry.at("role").clone())),
        ("instructions", Some(entry.at("instructions").clone())),
        ("model", when_set(entry.at("model"))),
        ("voice", when_set(entry.at("voice"))),
        ("bubbleColor", when_set(entry.at("bubbleColor"))),
        ("primary", when_set(entry.at("primary")).map(|_| json!(true))),
        ("chats", Some(json!(chats))),
        ("working", Some(json!(working))),
    ])
}

/// A paired device by id or name.
pub fn device(terminal: &dyn Terminal, reference: &Value) -> Result<Value> {
    let wanted = text(reference, 200, "a device's name or id")?;
    let devices = terminal.link().devices();
    by_id_or_name(&devices, &wanted, "device", "botkins devices list").cloned().map_err(|error| match error.code() {
        Some("NOT_FOUND") => coded("NOT_FOUND", format!("No paired device is called {wanted}. See `botkins devices list`.")),
        _ => error,
    })
}

/// A paired device that is a gadget, by name or id.
pub fn gadget(terminal: &dyn Terminal, reference: &Value) -> Result<Value> {
    let found = device(terminal, reference)?;
    if found.text("kind") != Some("gadget") {
        return Err(coded("NOT_FOUND", format!("{} isn't a gadget. See `botkins devices list`.", js::string(found.at("name")))));
    }
    Ok(found)
}

/// A device as the command line shows it.
pub fn device_view(entry: &Value) -> Value {
    view([
        ("id", Some(entry.at("id").clone())),
        ("name", Some(entry.at("name").clone())),
        ("person", entry.text("person").filter(|person| !person.is_empty()).map(|person| json!(person))),
        ("kind", Some(entry.at("kind").clone())),
        ("platform", Some(entry.at("platform").clone())),
        ("connected", Some(json!(entry.yes("connected")))),
        ("memberId", when_set(entry.at("memberId"))),
        ("pairedAt", Some(when(entry.at("createdAt")))),
        ("lastSeenAt", Some(when(entry.at("lastSeenAt")))),
    ])
}

/// The relay as the command line shows it.
pub fn relay_view(terminal: &dyn Terminal) -> Value {
    let status = terminal.link().status();
    let relay = status.at("relay");
    view([
        ("enabled", Some(json!(relay.yes("enabled")))),
        ("connected", Some(json!(relay.yes("connected")))),
        ("url", Some(relay.at("url").clone())),
        ("problem", when_set(relay.at("problem"))),
    ])
}

/// A pairing code as the command line shows it, with its QR code as text.
pub fn pairing_view(pairing: &Value) -> Value {
    if !crate::api::truth(pairing) {
        return Value::Null;
    }
    let url = pairing.text("url").unwrap_or("");
    json!({
        "code": pairing.at("code"),
        "url": pairing.at("url"),
        "expiresAt": pairing.number("expiresAt").map(|ms| time::iso(ms as i64)).unwrap_or_default(),
        "qr": crate::qr::qr_text(url),
    })
}

/// A model as `provider/id`, looked up in the catalog (`selection`).
pub async fn selection(req: &Req, reference: &Value, options: Option<Value>) -> Result<Value> {
    let wanted = text(reference, 300, "a model, as provider/model (see `botkins models`)")?;
    // Botkins Router ("model-router-v1"): "router" names the virtual model; its level is the thinking level (--effort).
    if wanted == "router" || wanted == "botkins-router/router" {
        return Ok(json!({"model": "router", "provider": "botkins-router"}));
    }
    let catalog = req.handler("models", options.into_iter().collect()).await?;
    let catalog = catalog.as_array().cloned().unwrap_or_default();
    let key = |model: &Value| format!("{}/{}", js::string(model.at("provider")), js::string(model.at("id")));
    let slash = wanted.find('/').filter(|at| *at > 0);
    let found =
        catalog.iter().find(|model| key(model) == wanted).or_else(|| catalog.iter().find(|model| model.text("id") == Some(wanted.as_str()))).or_else(|| {
            slash.and_then(|at| {
                let (provider, name) = (&wanted[..at], wanted[at + 1..].to_lowercase());
                catalog.iter().find(|model| model.text("provider") == Some(provider) && model.text("name").unwrap_or("").to_lowercase() == name)
            })
        });
    let Some(found) = found else {
        return Err(coded("NOT_FOUND", format!("No connected provider offers {wanted}. See `botkins models`.")));
    };
    Ok(view([("model", Some(found.at("id").clone())), ("provider", Some(found.at("provider").clone())), ("source", when_set(found.at("source")))]))
}

/// The chat as the workspace keeps it, with its messages; "Unknown chat" when there is none (`workspace.chat`).
pub fn chat(ws: &Workspace, id: &str) -> Result<Value> {
    ws.read().chat(id).map(|chat| chat.whole()).ok_or_else(|| bk_base::Error::new("Unknown chat"))
}

/// The chat without its messages, for a call that doesn't read them: none of them is read from the disk.
pub fn chat_head(ws: &Workspace, id: &str) -> Result<Value> {
    ws.read().chat(id).map(|chat| Value::Object(bk_state::Doc::to_map(chat))).ok_or_else(|| bk_base::Error::new("Unknown chat"))
}

/// How many of a list to name in a refusal: five, then "and N more".
fn short_list(entries: &[&Value], label: &dyn Fn(&Value) -> String) -> String {
    let shown: Vec<String> = entries.iter().take(5).map(|entry| format!("{} ({})", label(entry), js::string(entry.at("id")))).collect();
    let more = if entries.len() > 5 { format!(" and {} more", entries.len() - 5) } else { String::new() };
    format!("{}{more}", shown.join(", "))
}

/// One of a list by its id, or by its label: the exact label first, then the start of a label, then
/// the start of an id (6 characters at least). With `exact` (a remove, a revoke, a deny) only an id
/// or a whole label counts. `max` is how long the typed reference may be.
pub fn pick<'a>(list: &'a [Value], reference: &Value, what: &str, see: &str, label: &dyn Fn(&Value) -> String, exact: bool, max: usize) -> Result<&'a Value> {
    let wanted = text(reference, max, &format!("a {what}'s name or id"))?;
    if let Some(found) = list.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        return Ok(found);
    }
    let lower = wanted.to_lowercase();
    let name = |entry: &Value| label(entry).to_lowercase();
    type Match<'m> = Box<dyn Fn(&Value) -> bool + 'm>;
    let matchers: [Match; 3] = [
        Box::new(|entry| name(entry) == lower),
        Box::new(|entry| name(entry).starts_with(&lower)),
        Box::new(|entry| js::len(&wanted) >= 6 && entry.text("id").is_some_and(|id| id.starts_with(&wanted))),
    ];
    for matches in matchers.iter().take(if exact { 1 } else { 3 }) {
        let found: Vec<&Value> = list.iter().filter(|entry| matches(entry)).collect();
        if found.len() == 1 {
            return Ok(found[0]);
        }
        if found.len() > 1 {
            return Err(coded("AMBIGUOUS", format!("More than one {what} matches {wanted}: {}. Use its id (see `{see}`).", short_list(&found, label))));
        }
    }
    let only = if exact { " This takes a whole name or an id." } else { "" };
    Err(coded("NOT_FOUND", format!("There is no {what} called {wanted}.{only} See `{see}`.")))
}

/// The name of an entry, as a label for [`pick`].
pub fn name_of(entry: &Value) -> String {
    if entry.at("name").is_null() { String::new() } else { js::string(entry.at("name")) }
}
