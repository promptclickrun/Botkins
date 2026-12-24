//! `<data>/upkeep/state.json`: when each pass last ran, the cursors of the chats read, the quiet runs
//! of the day and the spend (`_loadState`, `saveState`, `dailySpendUsd`, `recordSpend`).

use std::path::Path;

use bk_base::{Json, Map, Result, Value, js, json};
use bk_memory::guard::OWNER_SCOPE;
use bk_models::usage::{day_key, run_api_cost};

use super::Upkeep;
use crate::staging::paths::write_atomic;

/// The file's content, in the order it is written.
#[derive(Clone, Debug)]
pub struct SavedState {
    pub pass_last_run: Map,
    pub night_last_day: Map,
    pub chat_cursors: Map,
    pub quiet_runs: Map,
    pub daily_spend: Map,
}

impl Default for SavedState {
    fn default() -> Self {
        Self { pass_last_run: Map::new(), night_last_day: Map::new(), chat_cursors: Map::new(), quiet_runs: Map::new(), daily_spend: Map::new() }
    }
}

const STATE_BYTES: usize = bk_memory::guard::caps::STATE_BYTES;

fn dollars(amount: f64) -> f64 {
    (amount * 1e9).round() / 1e9
}

impl SavedState {
    /// As written to the file.
    pub fn to_value(&self) -> Value {
        json!({
            "v": 1,
            "passLastRun": self.pass_last_run.clone(),
            "nightlyLastDay": self.night_last_day.clone(),
            "chatCursors": self.chat_cursors.clone(),
            "quietRuns": self.quiet_runs.clone(),
            "dailySpend": self.daily_spend.clone(),
        })
    }

    pub fn text(&self) -> String {
        format!("{}\n", js::stringify_indented(&self.to_value(), 2))
    }

    pub fn last_run(&self, key: &str) -> i64 {
        self.pass_last_run.get(key).and_then(Value::as_f64).map_or(0, |at| at as i64)
    }
}

/// Reads the file. Anything wrong with it is an empty state.
pub(super) fn load(file: &Path) -> SavedState {
    let Some(parsed) = std::fs::read_to_string(file).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok()) else { return SavedState::default() };
    let map = |key: &str| parsed.at(key).as_object().cloned().unwrap_or_default();
    SavedState {
        pass_last_run: map("passLastRun"),
        night_last_day: map("nightlyLastDay"),
        chat_cursors: map("chatCursors"),
        quiet_runs: map("quietRuns"),
        daily_spend: map("dailySpend"),
    }
}

impl Upkeep {
    /// Writes the file, forgetting the oldest cursors when it would go over its cap.
    pub fn save_state(&self) -> Result<()> {
        let mut saved = self.saved.lock();
        let mut raw = saved.text();
        if raw.len() > STATE_BYTES {
            let mut cursors: Vec<(String, f64)> =
                saved.chat_cursors.iter().map(|(id, cursor)| (id.clone(), cursor.number("lastConsolidatedTime").unwrap_or(0.0))).collect();
            cursors.sort_by(|a, b| a.1.total_cmp(&b.1));
            for (id, _) in cursors {
                if raw.len() <= STATE_BYTES {
                    break;
                }
                saved.chat_cursors.shift_remove(&id);
                raw = saved.text();
            }
        }
        if let Some(parent) = self.file.parent() {
            std::fs::create_dir_all(parent)?;
        }
        write_atomic(&self.file, raw.as_bytes())?;
        Ok(())
    }

    /// What a scope spent today, at list price: what was recorded, or what the runs of today add up to, whichever is more.
    pub fn daily_spend_usd(&self, state: &bk_state::State, bot_id: Option<&str>, now: i64) -> f64 {
        let key = bot_id.filter(|id| !id.is_empty()).unwrap_or(OWNER_SCOPE);
        let zone = self.time_zone(state);
        let today = day_key(now, Some(&zone));
        let tracked = self
            .saved
            .lock()
            .daily_spend
            .get(key)
            .filter(|record| record.text("day") == Some(today.as_str()))
            .and_then(|record| record.number("usd"))
            .unwrap_or(0.0);
        let tracked = if tracked.is_finite() { tracked } else { 0.0 };
        let mut from_runs = 0.0;
        for run in state.runs() {
            if !bk_base::json::truthy(&run.field("upkeep")) || run.bot_id.as_deref().filter(|id| !id.is_empty()).unwrap_or(OWNER_SCOPE) != key {
                continue;
            }
            let at = run.finished.unwrap_or(run.time);
            if day_key(at, Some(&zone)) != today {
                continue;
            }
            if let Some(cost) = run_api_cost(run) {
                from_runs += cost;
            }
        }
        dollars(tracked.max(from_runs))
    }

    /// Adds to today's spend. Spend is reported, never limited.
    pub fn record_spend(&self, bot_id: Option<&str>, usd: f64, now: i64) -> Result<()> {
        if !usd.is_finite() || usd <= 0.0 {
            return Ok(());
        }
        let ws = self.workspace()?;
        let key = bot_id.filter(|id| !id.is_empty()).unwrap_or(OWNER_SCOPE).to_owned();
        let (today, total) = {
            let state = ws.read();
            (day_key(now, Some(&self.time_zone(&state))), self.daily_spend_usd(&state, bot_id, now) + usd)
        };
        self.saved.lock().daily_spend.insert(key, json!({"day": today, "usd": dollars(total)}));
        self.save_state()
    }

    /// Sets a field of the state under a lock, then writes the file.
    pub(crate) fn remember(&self, change: impl FnOnce(&mut SavedState)) -> Result<()> {
        change(&mut self.saved.lock());
        self.save_state()
    }

    /// The cursor of a chat, or the start.
    pub(crate) fn cursor(&self, chat: &str) -> Value {
        self.saved.lock().chat_cursors.get(chat).cloned().unwrap_or_else(|| json!({"lastConsolidatedTime": 0, "lastConsolidatedIndex": 0}))
    }
}

/// A key of `passLastRun`.
pub fn pass_key(pass_id: &str, scope: &str) -> String {
    let mut key = String::from(pass_id);
    key.push(':');
    key.push_str(scope);
    key
}
