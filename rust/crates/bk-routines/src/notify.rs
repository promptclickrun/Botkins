//! The quiet hours, the first line of a text, and whom a routine's result is for: what reminders and
//! routines share with the notifications. What is shown on this computer is decided in
//! `bk-relay`'s `notify`.
//!
//! Follows desktop/desktop/notify.mjs and `resolveRoutineTargets` of workspace.mjs.

use bk_base::{Json, Value, js};
use bk_core::Workspace;
use bk_state::{Chat, Run, State};
use bk_team::notify_targets::{self as targets, Routing};

use crate::routines::Routines;

/// A time of day as minutes, the way `Number` reads each part: not a number when it isn't one.
fn minutes(text: &Value) -> f64 {
    let text = if text.is_null() { "undefined".to_owned() } else { js::string(text) };
    let mut parts = text.split(':').map(|part| js::to_number(&Value::String(part.to_owned())));
    parts.next().unwrap_or(f64::NAN) * 60.0 + parts.next().unwrap_or(f64::NAN)
}

/// Whether the moment falls in the quiet window. The start is inside, the end is not; equal times make an empty window.
pub fn in_quiet_hours(quiet: &Value, at: i64, zone: Option<&str>) -> bool {
    if !quiet.yes("enabled") {
        return false;
    }
    let (from, to) = (minutes(quiet.at("from")), minutes(quiet.at("to")));
    if from == to {
        return false;
    }
    let local = bk_base::time::in_zone(at, zone);
    let now = f64::from(local.hour()) * 60.0 + f64::from(local.minute());
    if from < to { from <= now && now < to } else { now >= from || now < to }
}

/// The local date of a moment in a zone, as "2026-12-21".
pub fn day_of(at: i64, zone: Option<&str>) -> String {
    let local = bk_base::time::in_zone(at, zone);
    format!("{:04}-{:02}-{:02}", local.year(), local.month(), local.day())
}

/// The first non-empty line of a text, trimmed of Markdown markers and shortened to `max` units.
pub fn first_line(text: &str, max: usize) -> String {
    let line = text
        .split('\n')
        .map(|line| js::trim(line.trim_start_matches(|ch: char| matches!(ch, '#' | '>' | '*' | '-' | '`') || js::is_space(ch))))
        .find(|line| !line.is_empty())
        .unwrap_or("");
    if js::len(line) > max { format!("{}…", js::head(line, max - 1)) } else { line.to_owned() }
}

/// `first_line` of whatever a field holds: nothing for null.
pub fn first_line_of(value: &Value, max: usize) -> String {
    if value.is_null() { String::new() } else { first_line(&js::string(value), max) }
}

impl Routines {
    /// Who a finished routine run notifies, from what the link knows. Nothing for a run that isn't a routine's.
    pub fn resolve_targets(&self, ws: &Workspace, state: &State, chat: &Chat, run: &Run) -> Option<Routing> {
        let entry = chat.schedules.iter().flatten().find(|entry| entry.at("id") == run.extra.at("scheduleId") && entry.truthy("routine"))?;
        // A proactive check speaks to the one person it looked out for: never to targets.
        if entry.truthy("proactive") || run.extra.truthy("proactive") {
            return None;
        }
        let data = self.notify_data(ws, state, &chat.bot_id);
        let (run_value, chat_value) = (serde_json::to_value(run).unwrap_or_default(), Value::Object(bk_state::Doc::to_map(chat)));
        Some(targets::resolve_routine_targets(Some(&run_value), Some(&chat_value), Some(entry), &data.context()))
    }
}
