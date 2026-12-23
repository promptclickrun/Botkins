//! The clock: what starts by itself, and the one timer that waits for the soonest of it (schedules.mjs and the scheduler of
//! runtime.mjs).
//!
//! A due chat schedule (a routine, or a prompt a chat scheduled with /every or /after), the self-destruct of a finished one-time
//! routine, a panel's refresh, a reminder and a private follow-up job are all looked at by one task. It computes the soonest time
//! any of them is due, sleeps until then and looks again; when nothing waits it has no timer at all and sleeps until something
//! says that a thing may have changed ([`Scheduler::poke`], or an event that ends a turn or opens a request).
//!
//! The clock may jump (a computer that slept, a changed date), and a timer counts time that passed while it ran. So a sleep is
//! never longer than [`LONGEST_SLEEP`]: a jump is noticed within a minute, and what was missed then collapses into one run.

use std::{
    sync::{Arc, Weak},
    time::Duration,
};

use bk_base::{Json, JsonMut, Value, json, now_ms};
use bk_core::Workspace;
use bk_state::State;
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use crate::{
    cron::next_time,
    dispatch::{BegunScript, Extra},
    outside::Outside,
    panels::Panels,
    reminders::Reminders,
    routines::Routines,
};

/// The longest the scheduler sleeps while something waits: how late it notices that the clock jumped.
pub const LONGEST_SLEEP: Duration = Duration::from_secs(60);
/// The shortest it sleeps, so a thing that stays due never makes it spin.
const SHORTEST_SLEEP: Duration = Duration::from_millis(250);
/// How long a schedule whose next time can't be found waits before it is looked at again.
const RETRY_MS: i64 = 60_000;

/// Whether a schedule entry is due: not paused, with a time that has come.
fn due_at(entry: &Value, now: i64) -> bool {
    entry.at("enabled") != &Value::Bool(false) && entry.at("nextAt").as_i64().is_some_and(|at| at <= now)
}

/// Whether a finished one-time routine's wait before it deletes itself is over.
fn expired(entry: &Value, now: i64) -> bool {
    entry.truthy("routine")
        && entry.at("deleteAfterRun") == &Value::Bool(true)
        && !entry.truthy("recurring")
        && entry.at("nextAt").is_null()
        && entry.at("deleteAfterRunAt").as_i64().is_some_and(|at| at <= now)
}

/// How the engine answered an occurrence that was handed to it.
#[derive(Clone, Copy, PartialEq)]
enum Outcome {
    /// It started a run, or nothing was to start.
    Started,
    /// It refused.
    Refused,
}

/// Moves a due schedule entry on: a recurring one to its next time (a missed time is not run again: what was missed is this
/// one occurrence), a one-time routine to finished, and a one-time prompt to nothing, which settling removes.
fn advance(slot: &mut Value, now: i64) {
    let entry = slot.clone();
    if entry.truthy("recurring") {
        let next = if entry.truthy("cron") {
            next_time(entry.at("cron"), entry.at("timezone"), now).unwrap_or_else(|error| {
                tracing::error!("Chat schedule: {}", error.message());
                now + RETRY_MS
            })
        } else {
            let (next, every) = (entry.at("nextAt").as_i64().unwrap_or(now), entry.at("intervalMs").as_i64().filter(|every| *every > 0).unwrap_or(RETRY_MS));
            next + (1 + (now - next).div_euclid(every)) * every
        };
        slot.put("nextAt", next);
    } else if entry.truthy("routine") {
        // A finished one-time routine stays listed under Finished with its runs.
        slot.put("nextAt", Value::Null);
        slot.put("finishedAt", now);
    } else {
        slot.put("nextAt", Value::Null);
    }
}

/// Tries at an occurrence that the engine refused, before it is let go: a refusal is most often a person's message that took the
/// chat a moment before, and the next try finds the chat free.
const TRIES: i64 = 3;

/// Whether the run of an occurrence that was marked on its schedule exists: the engine kept the `occurrence` that was sent with
/// it, or (for an engine that doesn't) it has no `occurrence` and is a scheduled run of the schedule that began after the occurrence was taken.
pub(crate) fn started(state: &State, chat: &str, entry: &Value) -> bool {
    let mark = entry.at("taking");
    let (id, at) = (mark.text("id"), mark.at("at").as_i64().unwrap_or(0));
    state.runs().iter().any(|run| {
        run.chat_id == chat
            && (id.is_some() && run.extra.text("occurrence") == id
                || (run.extra.at("occurrence").is_null()
                    && run.extra.at("scheduleId") == entry.at("id")
                    && run.extra.text("trigger") == Some("scheduled")
                    && run.time >= at))
    })
}

/// What one hold of the state took from a chat, to start once the state is let go.
enum Taken {
    /// A script routine: its run is written and the chat is its.
    Script { begun: BegunScript, entry: Value },
    /// An occurrence marked on its schedule that the engine is to start. `fresh` is false for one that a restart or a refusal left.
    Occurrence { entry: Value, id: String, fresh: bool, bot: String },
}

/// The scheduler of the host.
pub struct Scheduler {
    pub routines: Arc<Routines>,
    pub panels: Arc<Panels>,
    pub reminders: Arc<Reminders>,
    outside: Arc<dyn Outside>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl Scheduler {
    pub fn new(routines: Arc<Routines>, panels: Arc<Panels>, reminders: Arc<Reminders>, outside: Arc<dyn Outside>) -> Arc<Self> {
        Arc::new(Self { routines, panels, reminders, outside, task: Mutex::new(None) })
    }

    /// Says that something the scheduler waits for may have changed (a schedule was set, a turn ended, a request opened, the
    /// computer woke up): it looks again now.
    pub fn poke(&self) {
        self.routines.rearm.notify_one();
    }

    /// Starts the task. It ends when the workspace closes or [`Scheduler::stop`] is called.
    pub fn start(self: &Arc<Self>, ws: &Arc<Workspace>) {
        let (scheduler, ws) = (self.clone(), Arc::downgrade(ws));
        let task = tokio::spawn(async move { scheduler.run(ws).await });
        if let Some(old) = self.task.lock().replace(task) {
            old.abort();
        }
    }

    /// Ends the task and the scripts that run.
    pub fn stop(&self) {
        if let Some(task) = self.task.lock().take() {
            task.abort();
        }
        self.routines.stop_scripts();
    }

    async fn run(self: Arc<Self>, ws: Weak<Workspace>) {
        loop {
            let Some(ws) = ws.upgrade() else { return };
            if ws.is_closing() {
                return;
            }
            self.tick(&ws, now_ms()).await;
            let wake = self.next_wake(&ws, now_ms());
            let closing = ws.closing().clone();
            drop(ws);
            match wake {
                Some(at) => {
                    let wait = Duration::from_millis((at - now_ms()).max(0) as u64).clamp(SHORTEST_SLEEP, LONGEST_SLEEP);
                    tokio::select! {
                        () = tokio::time::sleep(wait) => {}
                        () = self.routines.rearm.notified() => {}
                        () = closing.cancelled() => return,
                    }
                }
                // Nothing to wait for: no timer.
                None => tokio::select! {
                    () = self.routines.rearm.notified() => {}
                    () = closing.cancelled() => return,
                },
            }
        }
    }

    /// Looks at everything that may be due at `now`, and starts what is. A chat gets one due schedule at a time, and a tick
    /// starts one panel's refresh; what is left is due again at once.
    pub async fn tick(&self, ws: &Arc<Workspace>, now: i64) {
        self.outside.proactive().sync_due(ws, now);
        self.tick_chat_schedules(ws, now);
        self.reminders.tick(ws, now);
        if let Err(error) = self.panels.tick(ws, now) {
            tracing::error!("Panel scheduler: {}", error.message());
        }
        // Private one-shots use the same clock, but never put source references in chat.schedules.
        self.outside.run_private_jobs(ws, now).await;
    }

    /// What a restart finds: a script that was running when Botkins closed is ended, and an occurrence that was taken from its
    /// schedule and has no run is started, once. Call it when the host starts, before the scheduler's task.
    pub fn recover(&self, ws: &Arc<Workspace>) {
        let now = now_ms();
        {
            let mut state = ws.write();
            let ids: Vec<String> = state
                .runs()
                .iter()
                .filter(|run| run.status == "Working" && run.extra.truthy("scriptRunning") && !ws.active.has(&run.chat_id))
                .map(|run| run.id.clone())
                .collect();
            for id in ids {
                let Some(run) = state.run_mut(&id) else { continue };
                while let Some(step) = run.steps.find_mut(|step| step.status.as_deref() == Some("Running")) {
                    step.status = Some("Interrupted".into());
                }
                let stopped = run.extra.truthy("stopRequested");
                run.ending = Some(if stopped { "stopped" } else { "interrupted" }.into());
                run.status = if stopped { "Stopped" } else { "Interrupted" }.into();
                run.detail = Some(if stopped { "" } else { "Botkins closed while the script ran." }.into());
                run.finished = Some(now);
                for key in ["stopRequested", "scriptRunning", "recovery"] {
                    run.extra.drop_field(key);
                }
                let chat = run.chat_id.clone();
                if let Some((chat, run)) = state.chat_and_run_mut(&chat, &id) {
                    bk_core::people::mark_interrupted(chat, run);
                }
            }
        }
        self.tick_chat_schedules(ws, now);
    }

    /// Starts the due prompts of chats and removes finished one-time routines whose time is up (`tickChatSchedules`).
    ///
    /// An occurrence is taken from its schedule whole, in one hold of the state: the schedule moves on (or a one-time one
    /// finishes), and a script routine's run is written with the chat taken. A chat that works is left alone, with its schedule
    /// still due. When the engine has to start the turn, which it does with the state of its own, the occurrence is first marked
    /// on the schedule (`taking`: an id, the time, the tries), and the mark is cleared in the hold that sees the run exist. A
    /// mark that is left (Botkins closed, or a person's message took the chat first) is started again: once, as the run it never
    /// had.
    pub fn tick_chat_schedules(&self, ws: &Arc<Workspace>, now: i64) {
        if ws.is_closing() {
            return;
        }
        let proactive = self.outside.proactive();
        let mut busy = Vec::new();
        let mut gone = Vec::new();
        let mut waiting = Vec::new();
        {
            let state = ws.read();
            for chat in state.chats() {
                let entries = chat.schedules.as_deref().unwrap_or_default();
                if ws.active.has(&chat.id) {
                    if entries.iter().any(|entry| entry.truthy("proactive") && due_at(entry, now)) {
                        busy.push((chat.bot_id.clone(), chat.created_by.clone().unwrap_or_else(|| bk_core::OWNER.into())));
                    }
                    continue;
                }
                // Sweep finished one-time routines whose post-run self-destruct window elapsed (e.g. across a restart).
                if entries.iter().any(|entry| expired(entry, now)) {
                    gone.push(chat.id.clone());
                } else if entries.iter().any(|entry| entry.truthy("taking") || due_at(entry, now)) {
                    waiting.push(chat.id.clone());
                }
            }
        }
        for (bot, person) in busy {
            proactive.skip_wake(ws, &bot, &person, "scheduled", now, "busy");
        }
        let mut taken = Vec::new();
        if !waiting.is_empty() {
            let mut state = ws.write();
            for id in waiting {
                if let Some(one) = self.take(ws, &mut state, &id, now) {
                    taken.push((id, one));
                }
            }
        }
        for (chat, one) in taken {
            match one {
                Taken::Script { begun, entry } => {
                    self.routines.spawn_script(ws, begun, &entry, None);
                }
                Taken::Occurrence { entry, id, fresh, bot } => {
                    if fresh && entry.truthy("proactive") {
                        proactive.schedule_opening(ws, &bot, &chat, now);
                    }
                    let extra = Extra { occurrence: Some(id.clone()), ..Extra::default() };
                    let outcome = match self.routines.dispatch(ws, &chat, &entry, "scheduled", &extra) {
                        Ok(_) => Outcome::Started,
                        Err(error) => {
                            tracing::error!("Chat schedule: {}", error.message());
                            // Someone else took the chat a moment before: that is no try, and the occurrence waits for it to be free.
                            if ws.active.has(&chat) {
                                continue;
                            }
                            Outcome::Refused
                        }
                    };
                    Self::settle(ws, &chat, entry.at("id"), &id, outcome);
                }
            }
        }
        for chat in gone {
            let (routines, ws) = (self.routines.clone(), ws.clone());
            tokio::spawn(async move {
                if let Err(error) = routines.remove(&ws, &chat).await
                    && !error.message().starts_with("Unknown chat")
                    && !error.message().starts_with("Unknown routine")
                {
                    tracing::error!("Routine self-destruct: {}", error.message());
                }
            });
        }
    }

    /// Takes what a chat has due, in the hold of the state that the caller has. Nothing when the chat works.
    fn take(&self, ws: &Arc<Workspace>, state: &mut State, chat_id: &str, now: i64) -> Option<Taken> {
        if ws.active.has(chat_id) {
            return None;
        }
        let chat = state.chat(chat_id)?;
        let bot = chat.bot_id.clone();
        let entries = chat.schedules.as_deref().unwrap_or_default();
        if let Some(entry) = entries.iter().find(|entry| entry.truthy("taking")).cloned() {
            if started(state, chat_id, &entry) {
                Self::settle_in(state, chat_id, entry.at("id"), entry.at("taking").text("id").unwrap_or_default(), Outcome::Started);
                return None;
            }
            let id = entry.at("taking").text("id").unwrap_or_default().to_owned();
            return Some(Taken::Occurrence { entry, id, fresh: false, bot });
        }
        let at = entries.iter().position(|entry| due_at(entry, now))?;
        let entry = entries[at].clone();
        let script = entry.truthy("routine") && !entry.truthy("proactive") && entry.truthy("script") && !entry.truthy("widgetId");
        let begun = if script { Some(self.routines.begin_script(ws, state, chat_id, &entry, "scheduled", None)) } else { None };
        let slot = state.chat_mut(chat_id)?.schedules.as_mut()?.get_mut(at)?;
        advance(slot, now);
        match begun {
            Some(Ok(begun)) => Some(Taken::Script { begun, entry }),
            Some(Err(error)) => {
                tracing::error!("Chat schedule: {}", error.message());
                None
            }
            None => {
                let id = bk_base::uuid();
                slot.put("taking", json!({"id": id, "at": now, "trigger": "scheduled", "tries": 0}));
                Some(Taken::Occurrence { entry, id, fresh: true, bot })
            }
        }
    }

    /// Ends the wait for an occurrence's run, in a hold of its own.
    fn settle(ws: &Arc<Workspace>, chat_id: &str, entry_id: &Value, occurrence: &str, outcome: Outcome) {
        Self::settle_in(&mut ws.write(), chat_id, entry_id, occurrence, outcome);
    }

    /// Ends the wait for an occurrence's run: when the run exists (or nothing was to start) the mark goes, and a one-time prompt
    /// of a chat goes with it; a refusal keeps the mark for another try, a few times.
    fn settle_in(state: &mut State, chat_id: &str, entry_id: &Value, occurrence: &str, outcome: Outcome) {
        let Some(list) = state.chat_mut(chat_id).and_then(|chat| chat.schedules.as_mut()) else { return };
        let Some(at) = list.iter().position(|slot| slot.at("id") == entry_id && slot.at("taking").text("id") == Some(occurrence)) else { return };
        let tries = list[at].at("taking").at("tries").as_i64().unwrap_or(0) + 1;
        if outcome == Outcome::Refused && tries < TRIES {
            let mark = list[at].at("taking").clone();
            list[at].put("taking", json!({"id": occurrence, "at": mark.at("at"), "trigger": "scheduled", "tries": tries}));
            return;
        }
        list[at].drop_field("taking");
        if !list[at].truthy("routine") && !list[at].truthy("recurring") {
            list.remove(at);
        }
    }

    /// The soonest time anything is due, or nothing when nothing waits. A time that has passed is `now` or earlier: look again at once.
    pub fn next_wake(&self, ws: &Arc<Workspace>, now: i64) -> Option<i64> {
        let mut times = Vec::new();
        {
            let state = ws.read();
            if self.outside.proactive().monitoring(ws, &state) {
                times.push(now.saturating_add(30_000));
            }
            for chat in state.chats() {
                // A chat that works is looked at again when its turn ends (`Event::Turn` pokes the scheduler).
                if ws.active.has(&chat.id) {
                    continue;
                }
                for entry in chat.schedules.iter().flatten() {
                    // An occurrence that was taken and has no run yet is started at once.
                    if entry.truthy("taking") {
                        times.push(now);
                    }
                    if entry.at("enabled") != &Value::Bool(false)
                        && let Some(at) = entry.at("nextAt").as_i64()
                    {
                        times.push(at);
                    }
                    if expired(entry, i64::MAX)
                        && let Some(at) = entry.at("deleteAfterRunAt").as_i64()
                    {
                        times.push(at);
                    }
                }
            }
            for panel in state.docs(bk_state::Docs::Panels) {
                let routine = panel.at("routine");
                if routine.truthy("enabled")
                    && !panel.text("refreshChatId").is_some_and(|chat| ws.active.has(chat))
                    && let Some(at) = routine.at("nextAt").as_i64()
                {
                    times.push(at);
                }
            }
        }
        times.extend(self.reminders.next_wake(ws, now));
        times.extend(self.outside.next_private_job(ws));
        times.into_iter().min()
    }
}
