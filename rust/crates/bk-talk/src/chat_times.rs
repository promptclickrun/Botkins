//! When a chat was made (`createdAt`, set once) and when its last turn ended (`completedAt`, set only
//! as a turn ends): the Threads list's order on the desktop app and the phone. Follows
//! desktop/chat-times.mjs. Chats saved before these fields get them once, at load, from what the
//! workspace already holds.

use std::collections::HashMap;

use bk_base::{Json, Value, json};
use bk_state::{Chat, Run};

fn finite(value: Option<i64>, extra: &Value) -> Option<f64> {
    value.map(|value| value as f64).or_else(|| extra.as_f64().filter(|number| number.is_finite()))
}

/// Fills `createdAt` and `completedAt` on chats that lack them. `createdAt` is the earliest of the
/// chat's message times, its runs' start times and its `time`. `completedAt` is the latest finish of
/// its runs, else its `time`. A chat that has them is left as it is.
///
/// A run's `time` always counts: a run without one reads as time 0 here.
pub fn backfill_chat_times(chats: &mut [Chat], runs: &[&Run]) {
    let mut started: HashMap<&str, f64> = HashMap::new();
    let mut finished: HashMap<&str, f64> = HashMap::new();
    for run in runs {
        if run.chat_id.is_empty() {
            continue;
        }
        let at = started.entry(&run.chat_id).or_insert(f64::INFINITY);
        *at = at.min(run.time as f64);
        if let Some(done) = run.finished {
            let at = finished.entry(&run.chat_id).or_insert(f64::NEG_INFINITY);
            *at = at.max(done as f64);
        }
    }
    for chat in chats {
        let time = chat.time as f64;
        if finite(chat.created_at, chat.extra.at("createdAt")).is_none() {
            let mut first = started.get(chat.id.as_str()).copied().unwrap_or(f64::INFINITY);
            for (_, message) in chat.messages.scan_from(0) {
                if let Some(at) = finite(message.time, message.extra.at("time")).filter(|at| *at < first) {
                    first = at;
                }
            }
            // A main chat keeps time 0 until its first turn; its own earliest record stands in then.
            let created = first.min(if time != 0.0 { time } else { f64::INFINITY });
            chat.created_at = Some(if created.is_finite() { created } else { time } as i64);
        }
        if finite(None, chat.extra.at("completedAt")).is_none() {
            let done = finished.get(chat.id.as_str()).copied();
            let value = done.map_or(time, |done| done.max(0.0));
            chat.extra.insert("completedAt".into(), json::number(value));
        }
    }
}
