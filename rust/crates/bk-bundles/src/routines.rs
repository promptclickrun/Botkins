//! A bot's routines while it moves: turned off here before anything is sent, remembered, turned on again here when a move fails,
//! and turned on at the destination only when the original is gone. Follows `disableSourceRoutines`, `restoreSourceRoutines`
//! and the `migrate.activate` and `migrate.rollback` operations in `node-convert.mjs`.

use bk_base::{Json, JsonMut, Value, json};
use bk_state::State;

/// Every routine of the bot's own chats is turned off; what each was is given back.
pub fn disable(state: &mut State, bot: &str) -> Value {
    let mut prior: Vec<Value> = Vec::new();
    let ids: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == bot && !bk_core::rules::is_group(chat)).map(|chat| chat.id.clone()).collect();
    for id in ids {
        let Some(chat) = state.chat_mut(&id) else { continue };
        for schedule in chat.schedules.iter_mut().flatten() {
            prior.push(json!({ "chatId": id, "scheduleId": schedule.at("id").clone(), "enabled": !schedule.no("enabled") }));
            schedule.put("enabled", false);
        }
    }
    Value::Array(prior)
}

/// Puts back what `disable` found.
pub fn restore(state: &mut State, prior: &Value) {
    for entry in prior.as_array().into_iter().flatten() {
        let Some(chat_id) = entry.text("chatId") else { continue };
        let changes = state.chat(chat_id).is_some_and(|chat| {
            chat.schedules.iter().flatten().any(|schedule| schedule.at("id") == entry.at("scheduleId") && schedule.at("enabled") != entry.at("enabled"))
        });
        if !changes {
            continue;
        }
        if let Some(chat) = state.chat_mut(chat_id) {
            for schedule in chat.schedules.iter_mut().flatten().filter(|schedule| schedule.at("id") == entry.at("scheduleId")) {
                schedule.put("enabled", entry.at("enabled").clone());
            }
        }
    }
}

/// Turns on what the source had on, for a bot that arrived; how many. Recurring routines get the time they next run.
pub fn activate(state: &mut State, bot: &str, now: i64) -> u64 {
    let mut activated = 0;
    let ids: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == bot && !bk_core::rules::is_group(chat)).map(|chat| chat.id.clone()).collect();
    for id in ids {
        let Some(chat) = state.chat_mut(&id) else { continue };
        for schedule in chat.schedules.iter_mut().flatten() {
            let enable = !schedule.no("originalEnabled");
            schedule.drop_field("originalEnabled");
            schedule.put("enabled", enable);
            if enable {
                activated += 1;
                if json::truthy(schedule.at("recurring"))
                    && json::truthy(schedule.at("cron"))
                    && let Ok(next) = bk_routines::cron::next_time(schedule.at("cron"), schedule.at("timezone"), now)
                {
                    schedule.put("nextAt", next);
                }
            }
        }
    }
    activated
}

/// Turns off every routine of a bot that arrived; how many were on.
pub fn deactivate(state: &mut State, bot: &str) -> u64 {
    let mut disabled = 0;
    let ids: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == bot && !bk_core::rules::is_group(chat)).map(|chat| chat.id.clone()).collect();
    for id in ids {
        let Some(chat) = state.chat_mut(&id) else { continue };
        for schedule in chat.schedules.iter_mut().flatten() {
            if !schedule.no("enabled") {
                schedule.put("enabled", false);
                disabled += 1;
            }
        }
    }
    disabled
}
