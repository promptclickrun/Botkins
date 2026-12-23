//! What a member changes for themself alone: their view of the bots and chats, and how the app shows
//! things to them. It is kept with the team, and never in the workspace.
//!
//! Follows `memberView` and the member's part of `dispatchChecked` in desktop/desktop/link/server.mjs.

use bk_base::{Json, JsonMut, Map, Result, Value, json};
use bk_core::rules;
use bk_state::{Doc, State};
use bk_team::{
    settings_sync::{carousel_order_field, chat_chip_order_field, chat_display_field},
    task_factory::task_filters_field,
    views::{in_chat, shared_bot_flags, view_of, with_bot_flags, with_chat_flags},
};

/// What of a member's `setPreferences` is their own, and what is left of it for the workspace.
pub(crate) fn own_preferences(patch: &Map) -> Result<(Map, Map)> {
    let (mut own, mut rest) = (Map::new(), patch.clone());
    if let Some(on) = rest.shift_remove("showRoutineChats") {
        if !on.is_boolean() {
            bk_base::refuse!("Choose on or off");
        }
        own.insert("showRoutineChats".into(), on);
    }
    if let Some(display) = rest.shift_remove("chatDisplay") {
        chat_display_field(Some(&display), None)?;
        // Part of it, which goes on top of what they chose before.
        own.insert("chatDisplay".into(), display);
    }
    type Field = fn(Option<&Value>) -> Result<Vec<Value>>;
    let lists: [(&str, Field); 3] = [("carouselOrder", carousel_order_field), ("chatChipOrder", chat_chip_order_field), ("taskFilters", task_filters_field)];
    for (name, field) in lists {
        if let Some(value) = rest.shift_remove(name) {
            own.insert(name.into(), field(Some(&value))?.into());
        }
    }
    Ok((own, rest))
}

/// The member's view after a call that changes it. Nothing when it stays as it is.
pub(crate) fn view_after(state: &State, team: &Value, member: &str, method: &str, args: &[Value]) -> Result<Option<Value>> {
    let first = args.first().unwrap_or(&Value::Null);
    let id = bk_base::js::string(first);
    let mut view = view_of(team, member);
    match method {
        "setBotFlags" => view = with_bot_flags(&view, &id, args.get(1)),
        "reorderBots" => {
            let order: Vec<Value> = first.as_array().into_iter().flatten().filter(|id| id.is_string()).take(500).cloned().collect();
            view.put("order", order);
        }
        "setChatFlags" => {
            let chat = state.chat(&id);
            let mut flags = args.get(1).cloned().unwrap_or_default();
            // A person can't mark a routine's chat unread.
            if flags.yes("unread") && chat.is_some_and(|chat| rules::is_routine_chat(chat) && !rules::is_unread(chat)) {
                flags.put("unread", false);
            }
            view = with_chat_flags(&view, &id, Some(&flags), chat.map(|chat| chat.time as f64));
        }
        "markChatsRead" => {
            let checked = bk_methods::remote::remote_args("markChatsRead", args, &bk_methods::context::Context::default())?;
            let mut changed = false;
            for id in checked.first().into_iter().flat_map(|ids| ids.as_array().into_iter().flatten()).filter_map(Value::as_str) {
                let Some(chat) = state.chat(id).filter(|chat| !rules::is_routine_chat(chat) || rules::is_unread(chat)) else { continue };
                if !in_chat(team, &Value::Object(chat.to_map()), member) {
                    continue;
                }
                let held = view.at("chats").at(id);
                if !held.truthy("unread") && held.whole("seen") == Some(chat.time) {
                    continue;
                }
                view = with_chat_flags(&view, id, Some(&json!({"unread": false})), Some(chat.time as f64));
                changed = true;
            }
            if !changed {
                return Ok(None);
            }
        }
        "setPreferences" => {
            for (name, value) in first.as_object().into_iter().flatten() {
                let value = if name == "chatDisplay" { chat_display_field(Some(value), view.get("chatDisplay"))? } else { value.clone() };
                view.put(name, value);
            }
        }
        _ => {}
    }
    Ok(Some(view))
}

/// What of a bot's flags is everybody's, and so goes to the workspace.
pub(crate) fn everybodys_flags(flags: Option<&Value>) -> Map {
    shared_bot_flags(flags)
}
