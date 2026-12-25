//! The one timer: it sleeps until the soonest of the quiet chats, the debounced passes and the
//! cadence passes, and sleeps for good when upkeep is switched off (`tick`, `start`, `stop`, `close`).

use std::sync::{Arc, atomic::Ordering};

use bk_base::{Json, Result, Value, json};
use bk_memory::{
    guard::{OWNER_SCOPE, is_owner_only_chat},
    live::Live,
};
use bk_models::usage::day_key;

use super::{QUIET_RESTART_MAX_AGE_MS, RETRY_MS, Upkeep, run::RunOptions, state::pass_key};
use crate::{
    clock::{DAY_MS, NIGHTLY_MISSED_WINDOW_MS, most_recent_nightly},
    passes::{Cadence, Pass},
    staging::recover::{Report, recover_staging},
};

const HOUR_MS: i64 = 60 * 60 * 1000;

/// A cadence pass that has nothing to do is asked again this much later. It counts as due all the
/// while, and to answer it can read all that was ever said: once a minute that is work all day.
const NOTHING_TO_DO_MS: i64 = HOUR_MS;

// The monotonic clock may pause during system sleep. Even without a shell
// wake notification, recheck wall time within fifteen minutes of resuming.
fn wait_ms(due: i64, now: i64) -> u64 {
    due.saturating_sub(now).clamp(0, 15 * 60_000) as u64
}

#[test]
fn wait_is_bounded_without_delaying_earlier_work() {
    assert_eq!(wait_ms(20, 25), 0);
    assert_eq!(wait_ms(30_000, 25), 29_975);
    assert_eq!(wait_ms(DAY_MS, 25), 900_000);
    assert_eq!(wait_ms(i64::MAX, -100), 900_000);
}

/// What the runner did when it started.
#[derive(Debug, Default)]
pub struct Started {
    pub recovered: Option<Report>,
    /// Chats read again after a restart: (chat id, bot id, age, delay).
    pub scheduled_chats: Vec<(String, String, i64, i64)>,
}

impl Upkeep {
    /// The bots a pass works for now (none for an owner pass: one run).
    fn targets(&self, state: &bk_state::State, pass: &dyn Pass) -> Vec<Option<String>> {
        if !pass.scopes().contains(&"bot") {
            return vec![None];
        }
        self.local_bots(state)
            .into_iter()
            .filter(|bot| self.enabled_in(state, Some(&bot.id), None) && pass.bot_filter(state, bot))
            .map(|bot| Some(bot.id.clone()))
            .collect()
    }

    /// When a cadence pass for this bot is due: now, or the time it will be.
    fn cadence_due(&self, pass: &dyn Pass, scope: &str, now: i64, zone: &str) -> Option<i64> {
        let key = pass_key(pass.id(), scope);
        let asked = self.timers.lock().not_due.get(&key).copied().filter(|at| *at <= now);
        let saved = self.saved.lock();
        let last = saved.last_run(&key);
        let due = match pass.cadence() {
            Cadence::Hourly => Some(if last == 0 { now } else { last + HOUR_MS }),
            Cadence::Daily => Some(if last == 0 { now } else { last + DAY_MS }),
            Cadence::Nightly => {
                let nightly = most_recent_nightly(now, zone);
                let ran = saved.night_last_day.get(&key).and_then(Value::as_str) == Some(nightly.day.as_str());
                if !ran && nightly.elapsed_ms <= NIGHTLY_MISSED_WINDOW_MS { Some(now) } else { Some(nightly.scheduled_at + DAY_MS) }
            }
            _ => None,
        };
        due.map(|due| due.max(asked.map_or(due, |at| at + NOTHING_TO_DO_MS)))
    }

    /// The soonest time anything needs the runner, or nothing when it is switched off or has nothing to wait for.
    pub fn next_due(&self) -> Option<i64> {
        let ws = self.workspace().ok()?;
        let now = self.now();
        let state = ws.read();
        if self.is_closed() || !self.global_enabled(&state) {
            return None;
        }
        let zone = self.time_zone(&state);
        let mut soonest: Option<i64> = None;
        let mut consider = |at: i64| soonest = Some(soonest.map_or(at, |held| held.min(at)));
        {
            let timers = self.timers.lock();
            timers.quiet.values().for_each(|at| consider(*at));
            timers.debounced.values().for_each(|held| consider(held.due));
        }
        let floor = self.timers.lock().last_tick + RETRY_MS;
        for pass in self.passes() {
            if !matches!(pass.cadence(), Cadence::Hourly | Cadence::Daily | Cadence::Nightly) {
                continue;
            }
            for target in self.targets(&state, pass.as_ref()) {
                let scope = target.as_deref().unwrap_or(OWNER_SCOPE);
                if let Some(due) = self.cadence_due(pass.as_ref(), scope, now, &zone) {
                    // A pass that is due but was held back is looked at again a minute later, not at once.
                    consider(if due <= now { due.max(floor) } else { due });
                }
            }
        }
        soonest
    }

    /// Runs every cadence pass that is due now.
    pub async fn tick(self: &Arc<Self>) -> Result<Vec<Value>> {
        let ws = self.workspace()?;
        let now = self.now();
        self.timers.lock().last_tick = now;
        if self.is_closed() || !self.global_enabled(&ws.read()) || self.is_on_battery() {
            return Ok(Vec::new());
        }
        let epoch = self.links.policy.epoch();
        let mut results = Vec::new();
        for pass in self.passes() {
            let cadence = pass.cadence();
            if !matches!(cadence, Cadence::Hourly | Cadence::Daily | Cadence::Nightly) {
                continue;
            }
            let (targets, zone) = {
                let state = ws.read();
                (self.targets(&state, pass.as_ref()), self.time_zone(&state))
            };
            for bot in targets {
                if epoch != self.links.policy.epoch() {
                    return Ok(results);
                }
                let scope = bot.as_deref().unwrap_or(OWNER_SCOPE);
                if self.cadence_due(pass.as_ref(), scope, now, &zone).is_some_and(|due| due > now) {
                    continue;
                }
                let key = pass_key(pass.id(), scope);
                let last = self.saved.lock().last_run(&key);
                let window = match cadence {
                    Cadence::Hourly if now - last >= HOUR_MS => Some(format!("hourly:{}", now.div_euclid(HOUR_MS))),
                    Cadence::Daily if now - last >= DAY_MS => Some(format!("daily:{}", day_key(now, Some(&zone)))),
                    Cadence::Nightly => {
                        let nightly = most_recent_nightly(now, &zone);
                        let ran = self.saved.lock().night_last_day.get(&key).and_then(Value::as_str) == Some(nightly.day.as_str());
                        (!ran && nightly.elapsed_ms <= NIGHTLY_MISSED_WINDOW_MS).then(|| format!("nightly:{}", nightly.day))
                    }
                    _ => None,
                };
                let Some(window) = window else { continue };
                let answer = self
                    .run_pass(
                        pass.id(),
                        RunOptions { bot_id: bot.clone(), window: Some(window), trigger: Some(cadence.name().to_owned()), ..RunOptions::default() },
                    )
                    .await?;
                // Only this waits. A bot that is busy, or upkeep that is held back, is looked at again a minute later.
                if answer.text("skipped") == Some("not-due") {
                    self.timers.lock().not_due.insert(key, now);
                } else {
                    self.timers.lock().not_due.remove(&key);
                }
                let mut row = json!({"passId": pass.id(), "botId": bot});
                for (key, value) in answer.as_object().into_iter().flatten() {
                    bk_base::JsonMut::put(&mut row, key, value.clone());
                }
                results.push(row);
            }
        }
        Ok(results)
    }

    /// Does what is due now: quiet chats, debounced passes, cadence passes.
    async fn fire(self: &Arc<Self>) {
        let now = self.now();
        let (chats, debounced) = {
            let mut timers = self.timers.lock();
            let chats: Vec<String> = timers.quiet.iter().filter(|(_, due)| **due <= now).map(|(id, _)| id.clone()).collect();
            for id in &chats {
                timers.quiet.remove(id);
            }
            let keys: Vec<String> = timers.debounced.iter().filter(|(_, held)| held.due <= now).map(|(key, _)| key.clone()).collect();
            let debounced: Vec<_> = keys.iter().filter_map(|key| timers.debounced.remove(key)).collect();
            (chats, debounced)
        };
        for chat in chats {
            let me = self.clone();
            tokio::spawn(async move {
                if let Err(error) = me.flush_quiet_chat(&chat).await {
                    tracing::debug!("upkeep quiet chat: {error}");
                }
            });
        }
        for held in debounced {
            let me = self.clone();
            tokio::spawn(async move {
                let window = held.window.unwrap_or_else(|| format!("debounced:{}", me.now()));
                let options = RunOptions { bot_id: held.bot_id, window: Some(window), trigger: Some("debounced".into()), ..RunOptions::default() };
                if let Err(error) = me.run_pass(&held.pass_id, options).await {
                    tracing::debug!("upkeep debounced pass: {error}");
                }
            });
        }
        // A quiet chat or a debounced pass can wake us between cadence ticks.
        // It must not also bring the next hourly/daily check forward.
        {
            let mut timers = self.timers.lock();
            if now < timers.last_tick.saturating_add(RETRY_MS) {
                return;
            }
            timers.last_tick = now;
        }
        if self.ticking.swap(true, Ordering::SeqCst) {
            return;
        }
        let me = self.clone();
        tokio::spawn(async move {
            if let Err(error) = me.tick().await {
                tracing::debug!("upkeep tick: {error}");
            }
            me.ticking.store(false, Ordering::SeqCst);
            me.poke();
        });
    }

    /// The timer: sleeps until `next_due`, or until something changes, and never wakes for nothing.
    async fn pump(self: Arc<Self>) {
        loop {
            if self.is_closed() {
                break;
            }
            let wake = self.wake.notified();
            tokio::pin!(wake);
            wake.as_mut().enable();
            match self.next_due() {
                None => {
                    tokio::select! { () = &mut wake => {}, () = self.closing.cancelled() => break }
                }
                Some(due) => {
                    let wait = wait_ms(due, self.now());
                    if wait == 0 {
                        self.fire().await;
                        // Whatever is still due is retried no sooner than a minute from now.
                        tokio::task::yield_now().await;
                        continue;
                    }
                    tokio::select! {
                        () = tokio::time::sleep(std::time::Duration::from_millis(wait)) => {},
                        () = &mut wake => {},
                        () = self.closing.cancelled() => break,
                    }
                }
            }
        }
    }

    /// Recovers what a crash left half done, schedules the chats worth reading again, and arms the timer.
    pub async fn start(self: &Arc<Self>) -> Result<Started> {
        if self.is_closed() {
            return Ok(Started::default());
        }
        let ws = self.workspace()?;
        let now = self.now();
        let report = {
            let cx = self.cx(&ws, "");
            recover_staging(&cx, &self.locks, now).await?
        };
        // Do not read old pages (or run the signal regexes) just to discover that this
        // workspace is off or the chat was last used months ago. A paged candidate is
        // checked for substance when its quiet timer fires, before a pass can run.
        let chats = {
            let state = ws.read();
            let live = Live::new(&ws, &state);
            state
                .chats()
                .iter()
                .filter_map(|chat| {
                    let last = chat.messages.last()?.time?;
                    if last == 0
                        || !(0..=QUIET_RESTART_MAX_AGE_MS).contains(&now.saturating_sub(last))
                        || !self.enabled_in(&state, Some(&chat.bot_id), None)
                        || !is_owner_only_chat(&live, chat)
                    {
                        return None;
                    }
                    Some((chat.id.clone(), chat.bot_id.clone(), last, chat.messages.in_memory() < chat.messages.len()))
                })
                .collect::<Vec<_>>()
        };
        let mut started = Started { recovered: Some(report), ..Started::default() };
        for (chat, bot, last, paged) in chats {
            if !paged && !self.analyze_chat(&ws, &chat).is_some_and(|(activity, _)| activity.eligible && activity.substantial) {
                continue;
            }
            let age = now - last;
            let debounce = self.options.quiet_debounce_ms;
            let delay = if age >= debounce { 0 } else { debounce - age };
            self.timers.lock().quiet.insert(chat.clone(), now + delay);
            started.scheduled_chats.push((chat, bot, age, delay));
        }
        if self.options.timer && !self.pumping.swap(true, Ordering::SeqCst) {
            // Like upkeep.mjs's setInterval, the first automatic cadence tick
            // comes after a minute. Explicit tick() calls still run immediately.
            self.timers.lock().last_tick = self.now();
            tokio::spawn(self.clone().pump());
        }
        self.poke();
        Ok(started)
    }

    /// Stops what runs for this bot (or every run), without telling anyone. Gives what was stopped.
    fn cancel_active(&self, bot_id: Option<&str>) -> Value {
        let mut stopped = Vec::new();
        for (key, entry) in self.active.lock().iter() {
            if bot_id.is_some_and(|bot| key != bot && entry.bot_id.as_deref() != Some(bot)) {
                continue;
            }
            entry.cancel.cancel();
            stopped.push(json!({"passId": entry.pass_id.as_str(), "botId": entry.bot_id.clone()}));
        }
        json!({"stopped": stopped})
    }

    /// Stops what runs for this bot (or every run) and tells the apps. Gives what was stopped.
    pub fn stop(&self, bot_id: Option<&str>) -> Value {
        let stopped = self.cancel_active(bot_id);
        if let Ok(ws) = self.workspace() {
            ws.tell(bk_core::Event::Told { name: "upkeep.active", about: json!({"botId": bot_id}) });
        }
        stopped
    }

    /// Forgets everything kept for a bot that is deleted.
    pub fn remove_bot(&self, bot_id: &str) -> Result<()> {
        let ws = self.workspace()?;
        let state = ws.read();
        self.remove_bot_in(&state, bot_id)
    }

    /// [`Upkeep::remove_bot`] for a caller that holds the state (a feature told that a bot goes).
    pub fn remove_bot_in(&self, state: &bk_state::State, bot_id: &str) -> Result<()> {
        if bot_id.is_empty() {
            return Ok(());
        }
        self.cancel_active(Some(bot_id));
        let bot_chats: Vec<String> = state.chats().iter().filter(|chat| chat.bot_id == bot_id).map(|chat| chat.id.clone()).collect();
        let known: Vec<String> = state.chats().iter().map(|chat| chat.id.clone()).collect();
        let suffix = format!(":{bot_id}");
        {
            let mut timers = self.timers.lock();
            timers.quiet.retain(|id, _| known.contains(id) && !bot_chats.contains(id));
            timers.debounced.retain(|key, _| !key.ends_with(&suffix));
            timers.not_due.retain(|key, _| !key.ends_with(&suffix));
        }
        self.remember(|saved| {
            saved.pass_last_run.retain(|key, _| !key.ends_with(&suffix));
            saved.night_last_day.retain(|key, _| !key.ends_with(&suffix));
            saved.quiet_runs.shift_remove(bot_id);
            saved.daily_spend.shift_remove(bot_id);
            saved.chat_cursors.retain(|id, _| known.contains(id) && !bot_chats.contains(id));
        })?;
        self.poke();
        Ok(())
    }

    /// Stops waiting for chats that are about to be taken out of the state.
    pub fn forget_chats(&self, chats: &[String]) {
        self.timers.lock().quiet.retain(|id, _| !chats.contains(id));
    }

    /// Drops what waits and stops what runs, but leaves the scheduler alive.
    pub fn cancel_reviews(&self) {
        for token in self.waiting.lock().values() {
            token.cancel();
        }
        self.stop(None);
        let mut timers = self.timers.lock();
        timers.quiet.clear();
        timers.debounced.clear();
    }

    /// Ends the timer and stops what runs.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.closing.cancel();
        {
            let mut timers = self.timers.lock();
            timers.quiet.clear();
            timers.debounced.clear();
        }
        for (_, entry) in self.active.lock().drain(..) {
            entry.cancel.cancel();
        }
        self.save_cut_off_runs();
        if let (Ok(ws), Some(listening)) = (self.workspace(), self.listening.lock().take()) {
            ws.events.off(listening);
        }
        self.poke();
    }
}
