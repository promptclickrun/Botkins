//! Reminders: one plain notification when something is left waiting on a person (desktop/desktop/reminders.mjs).
//!
//! No model and no proactive agent is needed. A question or approval still open after 15 minutes, a routine or task
//! run that ended needing the person, and a turn that stopped with steps of its plan left each get one. Each person
//! hears only of what is theirs. A reminder is sent once for each thing, never in quiet hours (it waits for them to
//! end), and at most [`REMINDER_CAP`] times a day for each person. Where one of the person's own bots watches for the
//! same kind of thing, the bot gets to it first.

use std::{collections::HashMap, sync::Arc};

use bk_base::{Json, JsonMut, Map, Value, js, json};
use bk_core::{Event, OWNER, Workspace};
use bk_state::{List, Run, State};
use parking_lot::Mutex;

use crate::{
    notify::{day_of, first_line, first_line_of, in_quiet_hours},
    outside::{Outside, Scope},
};

/// The most reminders one person gets in a day.
pub const REMINDER_CAP: i64 = 6;
/// How long a question or a run waits before it is worth a reminder.
pub const REQUEST_WAIT: i64 = 15 * 60 * 1000;
/// How old a run can be and still be raised.
pub const RUN_WINDOW: i64 = 24 * 60 * 60 * 1000;
/// How long a sent reminder stays in the snapshot for the link to pick up.
const RECENT_MS: i64 = 10 * 60_000;
/// How many days a sent key is remembered.
const SENT_DAYS: i64 = 14;
/// How much longer than its own cadence a watching bot is given to raise a thing first, in minutes.
const HEAD_START: i64 = 5;

/// Whether a run went wrong: it needs the person, or it failed.
pub fn run_failed(run: &Run) -> bool {
    run.status == "Needs you" || matches!(run.status.to_lowercase().as_str(), "failed" | "error")
}

/// How many steps of its plan a stopped run left open: nothing unless it stopped with some open.
pub fn open_steps(run: &Run) -> i64 {
    if run.extra.at("stoppedOpen") != &Value::Bool(true) {
        return 0;
    }
    let open = run.extra.at("plan").at("open");
    let count = match open {
        Value::Array(items) => items.len() as f64,
        other => js::to_number(other),
    };
    if count.is_finite() && count > 0.0 { count.floor() as i64 } else { 0 }
}

/// The newest run of each chat, by chat id: a turn that stopped is only worth raising while nothing came after it.
pub fn latest_runs(runs: &List<Run>) -> HashMap<&str, &Run> {
    let mut latest: HashMap<&str, &Run> = HashMap::new();
    for run in runs {
        let at = run.finished.unwrap_or(run.time);
        match latest.get(run.chat_id.as_str()) {
            Some(held) if at <= held.finished.unwrap_or(held.time) => {}
            _ => {
                latest.insert(&run.chat_id, run);
            }
        }
    }
    latest
}

fn steps(count: i64) -> String {
    format!("{count} {}", if count == 1 { "step" } else { "steps" })
}

/// A non-empty text, or the next one: JavaScript's `||` over strings.
fn either(first: Option<&str>, second: &str) -> String {
    first.filter(|text| !text.is_empty()).unwrap_or(second).to_owned()
}

/// What is waiting on a person now, in the words of its reminder. Pure: tests call it with a plain state.
///
/// `scope` is what the person may hear of. Each item is `{ key, kind, botId, chatId, title, body, at }`, where `key` is
/// the one the proactive agent's gate uses for the same thing, `kind` is the watch that covers it ("requests" or
/// "runs") and `at` is since when it waits. `ownerOnly` marks a request only the owner can answer. A request also
/// carries `requestId`, so a tap opens that very request.
pub fn waiting(state: &State, requests: &[Value], now: i64, scope: &Scope) -> Vec<Value> {
    let named = |bot: Option<&str>| bot.and_then(|id| state.bot(id)).map_or("A bot".to_owned(), |bot| bot.name.clone());
    let mut out = Vec::new();
    for request in requests {
        let at = match request.at("time") {
            Value::Null => request.at("createdAt"),
            time => time,
        };
        let Some(at) = at.as_f64().map(|at| at as i64) else { continue };
        if !(scope.request)(request) || now - at < REQUEST_WAIT {
            continue;
        }
        let chat = request.text("chatId").and_then(|id| state.chat(id));
        let bot = request.text("botId").or(chat.map(|chat| chat.bot_id.as_str()));
        let kind = request.text("kind");
        let owner_only = matches!(kind, Some("permission" | "secure"));
        let on = match kind {
            Some("permission") => "your approval",
            Some("secure") => "a secure input",
            _ => "your answer",
        };
        let mut item = Map::new();
        item.put("key", format!("request:{}", js::string(request.at("id"))));
        item.put("kind", "requests");
        if let Some(bot) = bot {
            item.put("botId", bot);
        }
        item.put("chatId", request.at("chatId").clone());
        item.put("requestId", request.at("id").clone());
        item.put("title", format!("{} is waiting on {on}", named(bot)));
        let line = first_line_of(request.at("title"), 140);
        item.put("body", either(Some(&line), &either(chat.and_then(|chat| chat.title.as_deref()), "Open Botkins to answer.")));
        item.put("at", at);
        if owner_only {
            item.put("ownerOnly", true);
        }
        out.push(Value::Object(item));
    }
    let latest = latest_runs(state.runs());
    for run in state.runs() {
        let open = open_steps(run);
        let failed = run_failed(run) && (!run.extra.at("scheduleId").is_null() || run.task_id.as_deref().is_some_and(|id| !id.is_empty()));
        let at = run.finished.unwrap_or(run.time);
        // Only the last thing that happened in a chat still waits: a later run means the person, or the routine, went on.
        if (!failed && open == 0)
            || !latest.get(run.chat_id.as_str()).is_some_and(|held| std::ptr::eq(*held, run))
            || now - at < REQUEST_WAIT
            || now - at > RUN_WINDOW
            || !(scope.run)(run)
        {
            continue;
        }
        let chat = state.chat(&run.chat_id);
        // A routine the person made quiet says nothing, here either.
        if failed
            && chat.is_some_and(|chat| {
                chat.schedules.iter().flatten().find(|entry| entry.at("id") == run.extra.at("scheduleId")).is_some_and(|entry| entry.no("notify"))
            })
        {
            continue;
        }
        let bot = chat.map(|chat| chat.bot_id.as_str());
        let mut item = Map::new();
        if failed {
            item.put("key", format!("run:{}", run.id));
            item.put("kind", "runs");
            if let Some(bot) = bot {
                item.put("botId", bot);
            }
            item.put("chatId", run.chat_id.as_str());
            item.put("title", format!("{} needs you", named(bot)));
            let what = either(run.title.as_deref(), &either(chat.and_then(|chat| chat.title.as_deref()), "A run"));
            let detail = run.detail.as_deref().filter(|detail| !detail.is_empty()).map(|detail| format!(": {}", first_line(detail, 140))).unwrap_or_default();
            item.put("body", first_line(&format!("{what}{detail}"), 140));
        } else {
            item.put("key", format!("stopped:{}", run.id));
            item.put("kind", "runs");
            if let Some(bot) = bot {
                item.put("botId", bot);
            }
            item.put("chatId", run.chat_id.as_str());
            item.put("title", format!("{} stopped with {} left", named(bot), steps(open)));
            let line = first_line(&either(chat.and_then(|chat| chat.title.as_deref()), run.title.as_deref().unwrap_or("")), 140);
            item.put("body", either(Some(&line), "Open the chat to go on."));
        }
        item.put("at", at);
        out.push(Value::Object(item));
    }
    out
}

/// Sends reminders, and remembers what it sent.
pub struct Reminders {
    outside: Arc<dyn Outside>,
    /// Sent lately, newest last: what the link reads from the snapshot. Not saved: a restart sends nothing twice (`sent` is saved).
    lately: Mutex<Vec<Value>>,
}

impl Reminders {
    pub fn new(outside: Arc<dyn Outside>) -> Self {
        Self { outside, lately: Mutex::new(Vec::new()) }
    }

    /// Whether the reminders switch is on (`settings.notifications.reminders`, on from the start).
    fn on(state: &State) -> bool {
        state.settings().at("notifications").at("reminders") != &Value::Bool(false)
    }

    /// Everyone who can be waited on: the owner and each team member.
    fn people(ws: &Workspace) -> Vec<String> {
        let team = ws.team();
        std::iter::once(OWNER.to_owned()).chain(team.list("members").iter().filter_map(|member| member.text("id").map(str::to_owned))).collect()
    }

    /// One plain notice for the owner about something outside any chat (a connection that its service ended, say).
    ///
    /// Sent once per `key`, never in quiet hours (it is dropped, not held: the page still shows it), and not counted
    /// against the daily cap. Answers whether it was sent.
    pub fn notice(&self, ws: &Arc<Workspace>, key: &str, title: &str, body: &str, now: i64) -> bool {
        if key.is_empty() || ws.is_closing() {
            return false;
        }
        let reminder = {
            let mut state = ws.write();
            if !Self::on(&state) || in_quiet_hours(state.settings().at("notifications").at("quietHours"), now, Some(&bk_base::time::local_zone())) {
                return false;
            }
            let reminders = state.key_mut("proactive").object_mut("reminders");
            let own = reminders.entry(OWNER).or_insert_with(|| json!({"sent": {}}));
            if !own.at("sent").is_object() {
                own.put("sent", json!({}));
            }
            if bk_base::json::truthy(own.at("sent").at(key)) {
                return false;
            }
            own.object_mut("sent").put(key, now);
            json!({"key": key, "title": title, "body": body, "person": OWNER, "ownerOnly": true, "sentAt": now})
        };
        self.lately.lock().push(reminder.clone());
        ws.tell(Event::Told { name: "reminder", about: reminder });
        ws.mark("reminders");
        true
    }

    /// The reminders sent in the last few minutes.
    pub fn recent(&self, now: i64) -> Vec<Value> {
        let mut lately = self.lately.lock();
        lately.retain(|reminder| now - reminder.at("sentAt").as_i64().unwrap_or(0) < RECENT_MS);
        lately.clone()
    }

    /// Looks for what is waiting and sends what is due. Answers what it sent. Called by the scheduler.
    pub fn tick(&self, ws: &Arc<Workspace>, now: i64) -> Vec<Value> {
        let zone = bk_base::time::local_zone();
        let quiet = {
            let state = ws.read();
            if !Self::on(&state) || ws.is_closing() {
                return Vec::new();
            }
            // Held, not dropped: what still waits when quiet hours end is sent then.
            in_quiet_hours(state.settings().at("notifications").at("quietHours"), now, Some(&zone))
        };
        if quiet {
            return Vec::new();
        }
        let requests = self.outside.open_requests(ws);
        let day = day_of(now, Some(&zone));
        let proactive = self.outside.proactive();
        let mut out = Vec::new();
        let mut plans = Vec::new();
        for person in Self::people(ws) {
            let due = {
                let state = ws.snapshot();
                let scope = proactive.scope(ws, &state, &person);
                waiting(&state, &requests, now, &scope)
            };
            plans.push((person, due));
        }
        // What the person was told, and what their bots watch, are asked while no state is held.
        let mut asked = Vec::new();
        for (person, due) in &plans {
            if due.is_empty() {
                asked.push((Vec::new(), None, None));
                continue;
            }
            asked.push((proactive.told(ws, person, now), proactive.watching(ws, person, "requests"), proactive.watching(ws, person, "runs")));
        }
        // User-set dates respect quiet hours but don't consume the nudge quota.
        let inbox = self.outside.stage_inbox_todos(ws, now);
        {
            let mut state = ws.write();
            let previous = state.key("proactive").at("reminders").clone();
            let mut next = previous.as_object().cloned().unwrap_or_default();
            for ((person, due), (told, requests_every, runs_every)) in plans.iter().zip(asked) {
                let held = previous.at(person);
                if due.is_empty() && held.is_null() {
                    continue;
                }
                let mut own = held.as_object().cloned().unwrap_or_default();
                let mut sent = own.get("sent").and_then(Value::as_object).cloned().unwrap_or_default();
                if own.get("day").and_then(Value::as_str) != Some(&day) {
                    own.put("day", day.as_str());
                    own.put("count", 0);
                }
                sent.retain(|_, at| now - at.as_i64().unwrap_or(0) <= SENT_DAYS * 86_400_000);
                let mut count = own.get("count").and_then(Value::as_i64).unwrap_or(0);
                for item in due {
                    if count >= REMINDER_CAP {
                        break;
                    }
                    let key = item.text("key").unwrap_or("");
                    if bk_base::json::truthy(sent.get(key).unwrap_or(&Value::Null)) || told.iter().any(|told| told == key) {
                        continue;
                    }
                    // One of this person's own bots watches for this: it may raise it with an offer to help. Give it its turn first.
                    let every = if item.text("kind") == Some("requests") { requests_every } else { runs_every };
                    if every.is_some_and(|every| every != 0 && now - item.at("at").as_i64().unwrap_or(0) < REQUEST_WAIT + (every + HEAD_START) * 60_000) {
                        continue;
                    }
                    sent.insert(key.to_owned(), now.into());
                    count += 1;
                    let mut words = item.as_object().cloned().unwrap_or_default();
                    words.shift_remove("kind");
                    words.shift_remove("at");
                    words.put("person", person.as_str());
                    words.put("sentAt", now);
                    out.push(Value::Object(words));
                }
                own.put("count", count);
                own.put("sent", Value::Object(sent));
                next.insert(person.clone(), Value::Object(own));
            }
            if inbox {
                out.insert(
                    0,
                    json!({"key": format!("inbox:{now}"), "person": OWNER, "ownerOnly": true, "sentAt": now, "title": "To-do reminder", "body": "Open My to-dos.", "item": {"kind": "todos"}}),
                );
            }
            if out.is_empty() {
                return out;
            }
            *state.key_mut("proactive").object_mut("reminders") = next;
        }
        self.lately.lock().extend(out.iter().cloned());
        for reminder in &out {
            ws.tell(Event::Told { name: "reminder", about: reminder.clone() });
        }
        ws.mark("reminders");
        out
    }

    /// The soonest time after `now` that a reminder could come due, or nothing when nothing waits.
    ///
    /// The thing that waits becomes due `REQUEST_WAIT` after it began, a watching bot's head start later, when quiet
    /// hours end, or when the day's cap is renewed at midnight.
    pub fn next_wake(&self, ws: &Arc<Workspace>, now: i64) -> Option<i64> {
        let zone = bk_base::time::local_zone();
        let requests = self.outside.open_requests(ws);
        let proactive = self.outside.proactive();
        let people = Self::people(ws);
        let mut offsets = vec![0];
        for person in &people {
            for kind in ["requests", "runs"] {
                if let Some(every) = proactive.watching(ws, person, kind).filter(|every| *every != 0) {
                    offsets.push((every + HEAD_START) * 60_000);
                }
            }
        }
        let state = ws.snapshot();
        if !Self::on(&state) {
            return None;
        }
        let mut times = Vec::new();
        // Everything that waits, as it would be at the end of its window: the whole of it counts.
        let everything = Scope::everything();
        let began = waiting(&state, &requests, i64::MAX / 4, &everything);
        let held_back = !waiting(&state, &requests, now, &everything).is_empty();
        for item in &began {
            let at = item.at("at").as_i64().unwrap_or(0);
            for offset in &offsets {
                let due = at + REQUEST_WAIT + offset;
                if due > now && (item.text("kind") != Some("runs") || due - REQUEST_WAIT <= at + RUN_WINDOW) {
                    times.push(due);
                }
            }
        }
        let quiet = state.settings().at("notifications").at("quietHours").clone();
        let capped =
            state.key("proactive").at("reminders").as_object().is_some_and(|all| all.values().any(|own| own.at("count").as_i64().unwrap_or(0) >= REMINDER_CAP));
        drop(state);
        if in_quiet_hours(&quiet, now, Some(&zone)) {
            // The first minute of the next stretch outside quiet hours.
            let minute = now - now.rem_euclid(60_000);
            if let Some(end) = (1..=1440).map(|step| minute + step * 60_000).find(|at| !in_quiet_hours(&quiet, *at, Some(&zone))) {
                times.push(end);
            }
        }
        if capped && held_back {
            let local = bk_base::time::in_zone(now, Some(&zone));
            if let Ok(midnight) = local.tomorrow().and_then(|day| day.start_of_day()) {
                times.push(midnight.timestamp().as_millisecond());
            }
        }
        if let Some(todo) = self.outside.next_inbox_todo(ws) {
            times.push(todo.max(now + 1));
        }
        times.into_iter().min()
    }
}
