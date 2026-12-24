//! Scoring: friction per 100 turns before a change against after it, and the verdict that follows,
//! and what a change's target says about who else reads it.
//!
//! Follows "Scoring" and the target helpers of `hill-climber.mjs`.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Json, Value, js, json::json, time};
use fancy_regex::Regex;

use crate::{
    jsre::{re, test},
    text::{display, pattern_key},
};

pub const DAY: i64 = 86_400_000;
pub const HOUR: i64 = 3_600_000;
/// Signals older than this are not looked at.
pub const SIGNAL_DAYS: i64 = 90;
/// A pattern that came back: this many times, in this many chats, within this many days.
pub const RECURRENCE_COUNT: usize = 3;
pub const RECURRENCE_CHATS: usize = 2;
pub const RECURRENCE_DAYS: i64 = 30;
/// How often a retro may run.
pub const COOLDOWN_GAP_MS: i64 = 6 * HOUR;
pub const COOLDOWN_PER_DAY: usize = 4;
pub const COOLDOWN_QUICK_PER_DAY: usize = 8;

/// The kinds of signal that count as friction.
const FRICTION: [&str; 3] = ["correction", "tool_failure", "error"];

pub fn is_friction(kind: &str) -> bool {
    FRICTION.contains(&kind)
}

/// `new Date(t).toISOString().slice(0, 10)`.
pub fn day_of(t: i64) -> String {
    time::iso(t)[..10].to_owned()
}

/// The time of a signal row.
pub fn time_of(row: &Value) -> Option<f64> {
    row.at("t").as_f64()
}

/// The signal's pattern key, made when it has none.
pub fn key_of(row: &Value) -> String {
    match row.at("key") {
        Value::Null => pattern_key(row),
        other => js::string(other),
    }
}

/// Whether the watch pattern fits the text, tool, error or key of a signal.
fn matches(watch: &Regex, row: &Value) -> bool {
    let parts: Vec<String> = ["text", "tool", "error", "key"].iter().map(|key| row.at(key)).filter(|value| crate::json_truthy(value)).map(js::string).collect();
    test(watch, &parts.join(" "))
}

/// Distinct (pattern, day) pairs: 38 identical failures in a day are one, a pattern that returns each day counts each day.
fn units(rows: &[&Value]) -> usize {
    rows.iter().map(|row| format!("{}@{}", key_of(row), day_of(time_of(row).unwrap_or(0.0) as i64))).collect::<HashSet<_>>().len()
}

/// How many turns, and how much friction, there were in a window of time.
#[derive(Clone, Debug, PartialEq)]
pub struct Window {
    pub turns: f64,
    pub friction: usize,
    pub rate: Option<f64>,
    pub watched: Option<usize>,
    pub watched_rate: Option<f64>,
}

impl Window {
    /// As the apps and the scoring rows show it.
    pub fn to_value(&self) -> Value {
        let number = |value: Option<f64>| value.map_or(Value::Null, bk_base::json::number);
        let mut out = bk_base::Map::new();
        out.insert("turns".into(), bk_base::json::number(self.turns));
        out.insert("friction".into(), json!(self.friction));
        out.insert("rate".into(), number(self.rate));
        if let Some(watched) = self.watched {
            out.insert("watched".into(), json!(watched));
            out.insert("watchedRate".into(), number(self.watched_rate));
        }
        Value::Object(out)
    }
}

/// `windowStats`: the turns of the days from `from` to `to`, and the friction signals in that time.
pub fn window_stats(signals: &[Value], turns_by_day: &Value, from: f64, to: f64, watch: Option<&Regex>) -> Window {
    let (first, last) = (day_of(from as i64), day_of(to as i64));
    let mut turns = 0.0;
    if let Some(days) = turns_by_day.as_object() {
        for (day, count) in days {
            if day.as_str() >= first.as_str() && day.as_str() < last.as_str() {
                turns += js::to_number(count);
            }
        }
    }
    let inside: Vec<&Value> =
        signals.iter().filter(|row| row.text("kind").is_some_and(is_friction) && time_of(row).is_some_and(|t| t >= from && t < to)).collect();
    let friction = units(&inside);
    let rate = |count: usize| (turns != 0.0).then(|| js::round(count as f64 / turns * 1000.0) / 10.0);
    let watched = watch.map(|watch| units(&inside.iter().copied().filter(|row| matches(watch, row)).collect::<Vec<_>>()));
    Window { turns, friction, rate: rate(friction), watched, watched_rate: watched.and_then(rate) }
}

/// `null` counts as 0 in a comparison.
fn n(value: Option<f64>) -> f64 {
    value.unwrap_or(0.0)
}

/// Keep, revert or wait, with the reason. Pure.
pub fn judge(before: &Window, after: &Window, watch: bool, min_turns: f64) -> (&'static str, String) {
    if after.turns < min_turns {
        return ("wait", format!("{}/{} turns since the change", js::number(after.turns), js::number(min_turns)));
    }
    if before.turns == 0.0 {
        // No baseline: judged on what it watches alone, so it never waits forever.
        if !watch {
            return ("keep", "no turns before the change and nothing to watch".into());
        }
        return if after.watched == Some(0) {
            ("keep", "the watched problem has not come back".into())
        } else {
            ("revert", "the watched problem is still seen".into())
        };
    }
    if watch && before.watched.is_some_and(|watched| watched > 0) {
        if after.watched_rate == Some(0.0) {
            return ("keep", "the watched problem stopped".into());
        }
        if n(after.watched_rate) >= n(before.watched_rate) {
            return ("revert", "the watched problem did not drop".into());
        }
        return ("keep", "the watched problem dropped".into());
    }
    if before.friction == 0 {
        return if after.friction <= 1 {
            ("keep", "no baseline friction and none added".into())
        } else {
            ("revert", "friction appeared after the change".into())
        };
    }
    if n(after.rate) <= n(before.rate) {
        return ("keep", "friction rate held or fell".into());
    }
    if n(after.rate) > n(before.rate) * 1.25 && after.friction >= 3 {
        return ("revert", "friction rate rose over 25%".into());
    }
    ("keep", "within noise".into())
}

/// A change is shared when other bots read it too: skills, the wiki, another bot's files, settings.
static SHARED: LazyLock<Regex> = LazyLock::new(|| re(r"^(skill(?!:)|new-skill|wiki|bot:|settings)\b|\bwiki\b|(^|\/)skills\/", "i"));

/// "own" or "shared": the scope a change is explicitly given, else what its target says.
pub fn scope_of(target: &Value, explicit: &Value) -> &'static str {
    match explicit.as_str() {
        Some("shared") => "shared",
        Some("own") => "own",
        _ if test(&SHARED, &display(target)) => "shared",
        _ => "own",
    }
}

const OWN_TARGETS: [&str; 5] = ["memory", "AGENTS.md", "USER.md", "TOOLS.md", "PROACTIVE_PREFERENCES.md"];

fn first_word(target: &str) -> &str {
    target.split(|c: char| js::is_space(c) || c == ':').next().unwrap_or_default()
}

/// What an unattended retro may change itself: its own memory, USER.md, AGENTS.md, TOOLS.md and
/// PROACTIVE_PREFERENCES.md, and its learned skills (`skill:<name>`).
pub fn own_target(target: &Value) -> bool {
    OWN_TARGETS.contains(&first_word(&display(target)))
}

static LEARNED_TARGET: LazyLock<Regex> = LazyLock::new(|| re(r"^skill:[a-z0-9][a-z0-9-]{0,63}$", ""));

/// Whether the target is a learned skill, `skill:<name>`.
pub fn learned_target(target: &Value) -> bool {
    test(&LEARNED_TARGET, &display(target))
}

/// What "the same target" means: memory, AGENTS.md or USER.md as a whole; anything else by its full name.
pub fn target_key(target: &Value) -> String {
    if own_target(target) { first_word(&display(target)).to_owned() } else { display(target) }
}
