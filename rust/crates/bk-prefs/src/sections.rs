//! Sections that sort bots, and the flags and names of chats.
//!
//! Follows `section`, `addSection`, `renameSection`, `orderSections`, `deleteSection`,
//! `setChatFlags`, `markChatsRead` and `renameChat` of desktop/agents.mjs, and `retireMainChat` of
//! link/main-chat.mjs.

use bk_base::{Error, Json, JsonMut, Map, Result, Value, json, refuse, uuid};
use bk_core::{
    people::{is_routine_chat, is_unread, mark_read},
    rules,
};
use bk_state::State;

use crate::util::{edit_bot, entries};

/// The sections, as a list the workspace holds.
fn sections(state: &mut State) -> &mut Vec<Value> {
    let held = state.key_mut("sections");
    if !held.is_array() {
        *held = Value::Array(Vec::new());
    }
    held.as_array_mut().unwrap_or_else(|| unreachable!("made a list just above"))
}

/// A section by its id.
pub fn section<'a>(state: &'a State, id: &Value) -> Result<&'a Value> {
    state.key("sections").as_array().into_iter().flatten().find(|held| held.at("id") == id).ok_or_else(|| Error::new("Unknown section"))
}

/// Adds a section and returns its id.
pub fn add_section(state: &mut State, name: &Value) -> Result<String> {
    let name = rules::text_field(name, 40, "section name")?;
    let id = uuid();
    sections(state).push(json!({"id": id, "name": name}));
    Ok(id)
}

/// Gives a section another name.
pub fn rename_section(state: &mut State, id: &Value, name: &Value) -> Result<()> {
    section(state, id)?;
    let name = rules::text_field(name, 40, "section name")?;
    if let Some(held) = sections(state).iter_mut().find(|held| held.at("id") == id) {
        held.put("name", name);
    }
    Ok(())
}

/// Puts the sections in the order of `ids`. Sections it doesn't name keep their order after the named ones.
pub fn order_sections(state: &mut State, ids: &Value) -> Result<()> {
    let Some(ids) = ids.as_array() else { refuse!("Give the section ids in their new order.") };
    let mut named: Vec<Value> = Vec::new();
    for id in ids {
        let held = section(state, id)?.clone();
        if !named.contains(&held) {
            named.push(held);
        }
    }
    let rest: Vec<Value> = sections(state).iter().filter(|held| !named.contains(held)).cloned().collect();
    named.extend(rest);
    *sections(state) = named;
    Ok(())
}

/// Deletes a section. Its bots are sorted into none.
pub fn delete_section(state: &mut State, id: &Value) -> Result<()> {
    section(state, id)?;
    sections(state).retain(|held| held.at("id") != id);
    let sorted: Vec<String> = state.bots().iter().filter(|bot| bot.extra.get("sectionId") == Some(id)).map(|bot| bot.id.clone()).collect();
    for bot in sorted {
        if let Some(bot) = state.bot_mut(&bot) {
            edit_bot(bot, |map| map.put("sectionId", Value::Null));
        }
    }
    Ok(())
}

/// Whether the chat that is archived was a Main chat, so that it has to be idle first.
pub fn retires_main(state: &State, id: &str, patch: &Map) -> bool {
    patch.yes("archived") && state.chat(id).is_some_and(|chat| chat.main == Some(true))
}

/// What a person's Main chat is when it is archived: an ordinary chat with its messages, so it can
/// never compete with the Main chat made next.
fn retire_main_chat(chat: &mut bk_state::Chat) {
    chat.main = None;
    for key in ["canvasClear", "activeFork", "forks"] {
        chat.extra.drop_field(key);
    }
    if !chat.extra.yes("titleSet") {
        chat.title = Some("Earlier Main chat".into());
    }
}

/// The checked flags of a chat, in the order given.
pub fn chat_flags(patch: &Value) -> Result<Map> {
    let mut next = Map::new();
    for (key, value) in entries(patch) {
        // How far the person has seen the chat's updates ("chat-updates-v1"): a time, which only moves forward.
        if key == "updatesSeenAt" {
            if value.as_f64().is_none_or(|at| !at.is_finite() || at < 0.0) {
                refuse!("Invalid chat flag");
            }
            next.put(&key, value);
            continue;
        }
        if !["pinned", "archived", "unread"].contains(&key.as_str()) {
            refuse!("Unknown chat flag");
        }
        if !value.is_boolean() {
            refuse!("Invalid chat flag");
        }
        next.put(&key, value);
    }
    Ok(next)
}

/// Pins, archives or marks a chat. `idle` says whether a Main chat may be archived now.
pub fn set_chat_flags(state: &mut State, id: &str, mut next: Map, idle: impl FnOnce() -> bool) -> Result<()> {
    rules::chat(state, id)?;
    // Archiving a Main chat retires it: it stays as an ordinary chat, and the next visit to the bot makes a new Main chat.
    let retires = retires_main(state, id, &next);
    if retires && !idle() {
        refuse!("Stop the running reply before deleting this chat.");
    }
    let Some(chat) = state.chat_mut(id) else { refuse!("Unknown chat") };
    if retires {
        retire_main_chat(chat);
    }
    // A person can't mark a routine's chat unread.
    if is_routine_chat(chat) && next.yes("unread") && !is_unread(chat) {
        next.put("unread", false);
    }
    for (key, value) in &next {
        let flag = value.as_bool();
        match key.as_str() {
            "pinned" => chat.pinned = flag,
            "archived" => chat.archived = flag,
            "updatesSeenAt" => {
                let before = chat.extra.number("updatesSeenAt").unwrap_or(0.0);
                chat.extra.put(key, bk_base::json::number(value.as_f64().unwrap_or(0.0).max(before)));
            }
            _ if flag == Some(true) => chat.unread = flag,
            _ => {
                mark_read(chat);
                chat.unread = flag;
            }
        }
    }
    Ok(())
}

/// Marks chats as read. Returns whether any changed.
pub fn mark_chats_read(state: &mut State, ids: &Value) -> Result<bool> {
    let Some(ids) = ids.as_array() else { refuse!("Expected a list of chat ids") };
    let mut unique: Vec<&str> = Vec::new();
    for id in ids {
        match id.as_str() {
            Some(id) if !id.is_empty() && bk_base::js::len(id) <= 200 && !id.contains('\0') => {
                if !unique.contains(&id) {
                    unique.push(id);
                }
            }
            _ => refuse!("Invalid chat id"),
        }
    }
    let mut changed = false;
    for id in unique {
        if let Some(chat) = state.chat(id)
            && chat.unread == Some(true)
            && let Some(chat) = state.chat_mut(id)
        {
            mark_read(chat);
            changed = true;
        }
    }
    Ok(changed)
}

/// A title the person gave. It stays: auto-summarize no longer renames the chat.
pub fn rename_chat(state: &mut State, id: &str, title: &Value) -> Result<()> {
    let chat = rules::chat(state, id)?;
    if chat.main == Some(true) {
        refuse!("Main chat keeps its name.");
    }
    if chat.extra.truthy("topicChannel") {
        refuse!("Use Edit channel to change this channel's name.");
    }
    let title = rules::text_field(title, 120, "chat title")?;
    if let Some(chat) = state.chat_mut(id) {
        chat.title = Some(title);
        chat.extra.put("titleSet", true);
    }
    Ok(())
}
