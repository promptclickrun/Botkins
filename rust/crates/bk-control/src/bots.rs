//! A bot, its model, and the model providers (`bots.*` of `control.mjs`, `providers.*`, `models.*`).

use std::slice;

use bk_base::{Json, Result, Value, js, json};
use bk_fleet::parse_scoped_id;

use crate::{
    api::{Api, Req, bad, coded, text, truth, typed, view, when_set},
    lookup::{bot, bot_view, selection},
    remote::{Entry, Remote, chat_working},
};

/// A bot's voice of its own with a change put into it (`mergeVoice`). A field that is named
/// changes; "" or null takes it back to Settings › Voice; the rest stays. Another provider for a part
/// drops the model and voice it had, which wouldn't fit it (the speed stays).
pub fn merge_voice(current: &Value, change: &Value) -> Result<Value> {
    let refusal = || bad("Give the bot's voice as reading and live choices.");
    let Some(change) = change.as_object() else { return Err(refusal()) };
    let mut next = bk_base::Map::new();
    for section in ["tts", "live"] {
        let had = current.at(section).as_object().cloned().unwrap_or_default();
        let Some(given) = change.get(section) else {
            if !had.is_empty() {
                next.insert(section.into(), Value::Object(had));
            }
            continue;
        };
        let Some(given) = given.as_object() else { return Err(refusal()) };
        let named = given.get("provider").is_some_and(|provider| {
            let new = if truth(provider) { Some(provider) } else { None };
            new != had.get("provider")
        });
        let mut part = if named {
            let mut kept = bk_base::Map::new();
            if section == "tts"
                && let Some(speed) = had.get("speed")
            {
                kept.insert("speed".into(), speed.clone());
            }
            kept
        } else {
            had
        };
        for (key, value) in given {
            if value == &json!("") || value.is_null() {
                part.shift_remove(key);
            } else {
                part.insert(key.clone(), value.clone());
            }
        }
        if !part.is_empty() {
            next.insert(section.into(), Value::Object(part));
        }
    }
    Ok(if next.is_empty() { Value::Null } else { Value::Object(next) })
}

fn given_text(value: &Value, otherwise: &str) -> String {
    match value.as_str() {
        Some(given) if !js::trim(given).is_empty() => given.to_owned(),
        _ => otherwise.to_owned(),
    }
}

/// A bot of another computer as the command line shows it.
fn bot_there(entry: &Entry, found: &Value) -> Value {
    let id = found.at("id");
    let mine = || entry.chats().iter().filter(|chat| chat.at("botId") == id);
    view([
        ("id", Some(entry.scope(id))),
        ("name", found.get("name").cloned()),
        ("role", Some(if found.at("role").is_null() { json!("") } else { found.at("role").clone() })),
        ("instructions", found.get("instructions").cloned()),
        ("model", when_set(found.at("model"))),
        ("voice", when_set(found.at("voice"))),
        ("bubbleColor", when_set(found.at("bubbleColor"))),
        ("primary", when_set(found.at("primary")).map(|_| json!(true))),
        ("chats", Some(json!(mine().filter(|chat| !chat.truthy("temporary")).count()))),
        ("working", Some(json!(mine().any(|chat| chat_working(&entry.snapshot, chat.text("id").unwrap_or("")))))),
        ("hostId", Some(json!(entry.id()))),
        ("hostName", Some(entry.host.at("name").clone())),
    ])
}

fn shown_bots(entry: &Entry) -> impl Iterator<Item = Value> {
    entry.bots().iter().filter(|found| !found.truthy("hidden")).map(move |found| bot_there(entry, found))
}

/// A bot of this computer as the unified view lists it.
fn bot_here(req: &Req, entry: &Value, name: &str) -> Value {
    let mut shown = bot_view(&req.ws, entry);
    if let Some(map) = shown.as_object_mut() {
        map.insert("hostId".into(), json!("local"));
        map.insert("hostName".into(), json!(name));
    }
    shown
}

fn no_bot(reference: &Value) -> bk_base::Error {
    coded("NOT_FOUND", format!("There is no bot called {}. See `botkins bots list`.", typed(reference)))
}

async fn list_bots(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    if remote.focused().is_some() {
        return Ok(Value::Array(shown_bots(&remote.ready().await?).collect()));
    }
    let held = crate::lookup::bots(&req.ws);
    if !remote.unified() {
        return Ok(Value::Array(held.iter().map(|entry| bot_view(&req.ws, entry)).collect()));
    }
    let name = remote.local_name();
    let mut rows: Vec<Value> = held.iter().map(|entry| bot_here(&req, entry, &name)).collect();
    for entry in &remote.entries() {
        rows.extend(shown_bots(entry));
    }
    Ok(Value::Array(rows))
}

async fn get_bot(req: Req) -> Result<Value> {
    let remote = Remote::of(&req)?;
    let reference = req.arg(0);
    let parsed = parse_scoped_id(&typed(reference));
    if remote.focused().is_some() {
        let entry = remote.ready().await?;
        if parsed.is_some_and(|parsed| parsed.host_id != entry.id()) {
            remote.refuse_inactive(reference, "bot")?;
        }
        let (entry, found) = remote.find_bot(reference, slice::from_ref(&entry))?.ok_or_else(|| no_bot(reference))?;
        return Ok(bot_there(entry, &found));
    }
    if remote.unified() {
        let entries = remote.entries();
        let there = || Ok::<_, bk_base::Error>(remote.find_bot(reference, &entries)?.map(|(entry, found)| bot_there(entry, &found)));
        if parsed.is_some() {
            return there()?.ok_or_else(|| no_bot(reference));
        }
        return match bot(&req.ws, reference) {
            Ok(found) => Ok(bot_here(&req, &found, &remote.local_name())),
            Err(error) if error.code() == Some("NOT_FOUND") => there()?.ok_or(error),
            Err(error) => Err(error),
        };
    }
    remote.refuse_inactive(reference, "bot")?;
    Ok(bot_view(&req.ws, &bot(&req.ws, reference)?))
}

/// The bot of this computer that `bots.edit` and `bots.remove` change. Another computer's can't be changed from here.
fn own_bot(req: &Req, doing: &str) -> Result<Value> {
    let remote = Remote::of(req)?;
    let reference = req.arg(0);
    let refused = |name: String| coded("UNSUPPORTED", format!("{doing} bots on {name} isn't supported from this terminal yet."));
    if let Some(focused) = remote.focused() {
        return Err(refused(js::string(focused.at("name"))));
    }
    if let Some(parsed) = parse_scoped_id(&typed(reference)) {
        if remote.unified() {
            return Err(refused(remote.entry(&parsed.host_id).map_or(parsed.host_id, |entry| entry.name())));
        }
        remote.refuse_inactive(reference, "bot")?;
    }
    match bot(&req.ws, reference) {
        Err(error) if error.code() == Some("NOT_FOUND") && remote.unified() => {
            let entries = remote.entries();
            match remote.find_bot(reference, &entries)? {
                Some((entry, _)) => Err(refused(entry.name())),
                None => Err(error),
            }
        }
        found => found,
    }
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("bots.list", list_bots);
    api.add("bots.get", get_bot);
    api.add("bots.add", add_bot);
    api.add("bots.edit", edit_bot);
    api.add("bots.remove", |req| async move {
        let found = own_bot(&req, "Removing")?;
        req.handler("deleteBot", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name")}))
    });
    crate::models::add(api);
}

async fn add_bot(req: Req) -> Result<Value> {
    let data = req.options(0).clone();
    let name = text(data.at("name"), 48, "the bot a name")?;
    // The model is looked up first, so a bot is never left behind half made.
    let model = if truth(data.at("model")) { Some(selection(&req, data.at("model"), None).await?) } else { None };
    let mut fields = bk_base::Map::new();
    fields.insert("name".into(), json!(name));
    fields.insert("role".into(), json!(given_text(data.at("role"), "Assistant")));
    fields.insert("instructions".into(), json!(given_text(data.at("instructions"), "Help with what you are asked, clearly and briefly.")));
    if data.has("bubbleColor") {
        fields.insert("bubbleColor".into(), data.at("bubbleColor").clone());
    }
    let id = req.handler("addBot", vec![Value::Object(fields)]).await?;
    if let Some(model) = model {
        req.handler("setModel", vec![json!("bot"), id.clone(), model]).await?;
    }
    Ok(bot_view(&req.ws, &bot(&req.ws, &id)?))
}

async fn edit_bot(req: Req) -> Result<Value> {
    let found = own_bot(&req, "Editing")?;
    let patch = req.options(1).clone();
    let mut fields = bk_base::Map::new();
    for key in ["name", "role", "instructions", "bubbleColor"] {
        if patch.has(key) {
            fields.insert(key.into(), patch.at(key).clone());
        }
    }
    // A voice of its own: what is named changes and the rest stays; "" goes back to Settings › Voice; null clears it all.
    if patch.has("voice") {
        let voice = if patch.at("voice").is_null() { Value::Null } else { merge_voice(found.at("voice"), patch.at("voice"))? };
        fields.insert("voice".into(), voice);
    }
    let id = found.at("id").clone();
    if !fields.is_empty() {
        req.handler("updateBot", vec![id.clone(), Value::Object(fields)]).await?;
    }
    if patch.has("model") {
        let model = patch.at("model");
        let chosen = if model.is_null() || model == &json!("") { Value::Null } else { selection(&req, model, None).await? };
        req.handler("setModel", vec![json!("bot"), id.clone(), chosen]).await?;
    }
    Ok(bot_view(&req.ws, &bot(&req.ws, &id)?))
}
