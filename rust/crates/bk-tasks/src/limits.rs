//! How many Task Board tasks may run at once: on the whole computer, and for each bot.
//!
//! Follows desktop/desktop/task-limits.mjs. The person's setting wins, else the environment (for a
//! headless host), else no limit. 0 means unlimited everywhere.

use bk_base::{Error, Json, Result, Value, js, json};

/// No limit.
pub const UNLIMITED: i64 = 0;

/// One limit: its range, its environment variable and what it counts.
#[derive(Clone, Copy, Debug)]
pub struct Limit {
    pub key: &'static str,
    pub min: i64,
    pub max: i64,
    pub env: &'static str,
    pub what: &'static str,
}

/// The two limits, in the order they are shown.
pub const TASK_LIMITS: [Limit; 2] = [
    Limit { key: "tasksMax", min: 1, max: 9999, env: "BOTKINS_TASKS_MAX", what: "tasks at once" },
    Limit { key: "tasksPerBot", min: 1, max: 9999, env: "BOTKINS_TASKS_PER_BOT", what: "tasks at once for each bot" },
];

fn spec(key: &str) -> Option<&'static Limit> {
    TASK_LIMITS.iter().find(|limit| limit.key == key)
}

fn valid(limit: &Limit, value: &Value) -> bool {
    bk_base::json::whole(value).is_some_and(|value| value == UNLIMITED || (value >= limit.min && value <= limit.max))
}

/// A setting's value as saved: 0 (unlimited) or a whole number in its range, or null to clear it. Anything else is refused.
pub fn task_limit_field(key: &str, value: &Value) -> Result<Value> {
    let Some(limit) = spec(key) else { return Err(Error::new("Unknown limit")) };
    if value.is_null() {
        return Ok(Value::Null);
    }
    if !valid(limit, value) {
        return Err(Error::new(format!("Choose 0 (unlimited) or {} to {} {}.", limit.min, limit.max, limit.what)));
    }
    Ok(value.clone())
}

/// An environment value: 0 or "unlimited" for no limit, a whole number clamped to its range, or nothing when it is neither.
fn from_env(limit: &Limit, env: &dyn Fn(&str) -> Option<String>) -> Option<i64> {
    let raw = env(limit.env)?;
    let word = js::trim(&raw);
    if word.eq_ignore_ascii_case("unlimited") || word.eq_ignore_ascii_case("none") {
        return Some(UNLIMITED);
    }
    let digits = word.strip_prefix('-').unwrap_or(word);
    if digits.is_empty() || digits.len() > 6 || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let number: i64 = word.parse().ok()?;
    Some(if number <= 0 { UNLIMITED } else { number.min(limit.max) })
}

/// Whether `count` tasks already reach a limit (0 never does).
pub fn at_limit(count: i64, limit: i64) -> bool {
    limit != UNLIMITED && count >= limit
}

/// The limits in force: `{ defaults: { tasksMax, tasksPerBot }, tasksMax, tasksPerBot }`, each 0 for unlimited.
/// `defaults` is what each limit is without the person's setting (the environment's, else unlimited).
pub fn task_limits(settings: &Value, env: &dyn Fn(&str) -> Option<String>) -> Value {
    let mut defaults = json!({});
    let mut out = json!({});
    let mut limits = bk_base::Map::new();
    for limit in &TASK_LIMITS {
        let fallback = from_env(limit, env).unwrap_or(UNLIMITED);
        defaults[limit.key] = json!(fallback);
        let saved = settings.at(limit.key);
        limits.insert(limit.key.to_owned(), if valid(limit, saved) { saved.clone() } else { json!(fallback) });
    }
    out["defaults"] = defaults;
    for (key, value) in limits {
        out[key.as_str()] = value;
    }
    out
}

/// The limits in force as two numbers: on the whole computer, and for each bot.
pub fn limits_of(settings: &Value, env: &dyn Fn(&str) -> Option<String>) -> (i64, i64) {
    let limits = task_limits(settings, env);
    (limits.whole("tasksMax").unwrap_or(0), limits.whole("tasksPerBot").unwrap_or(0))
}

/// The process environment.
pub fn process_env(name: &str) -> Option<String> {
    std::env::var(name).ok()
}
