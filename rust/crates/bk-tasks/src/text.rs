//! Words and checks of a task's fields.
//!
//! Follows the top of desktop/desktop/tasks.mjs.

use bk_base::{Error, Json, Result, Value, js};
use bk_team::task_roles::MAX_TASK_UPDATE_CHARS;

pub const LANES: [&str; 6] = ["later", "ready", "working", "review", "blocked", "done"];
pub const PRIORITIES: [&str; 4] = ["low", "normal", "high", "urgent"];
pub const REVIEW_MODES: [&str; 4] = ["person", "creator", "auto", "bot"];
pub const KINDS: [&str; 2] = ["task", "epic"];
/// Tasks a bot may create in one turn.
pub const PER_TURN: usize = 10;
/// Unfinished tasks on the board.
pub const MAX_OPEN: usize = 200;
pub const MAX_HISTORY: usize = 50;
pub const MAX_UPDATES: usize = 100;
/// Characters for full plans and specs in task and epic details.
pub const MAX_TASK_DETAILS: usize = 100_000;
/// Tasks one task may wait on.
pub const MAX_DEPENDS: usize = 8;
/// A task, its parent, that one's parent, and so on.
pub const MAX_DEPTH: usize = 5;
/// Characters of a finished task's result in the message of a task that waited on it.
pub const RESULT_SHOWN: usize = 1500;
/// Wait 15 minutes of idle chat before marking a stopped task Blocked.
pub const STOP_IDLE_MS: i64 = 15 * 60 * 1000;

/// A task's details, trimmed; nothing is "".
pub fn body(value: &Value) -> Result<String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) if js::len(text) <= MAX_TASK_DETAILS => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new("Use up to 100,000 characters for details.")),
    }
}

/// A note that goes with a move, trimmed; nothing is "".
pub fn note_field(value: &Value) -> Result<String> {
    match value {
        Value::Null => Ok(String::new()),
        Value::String(text) if js::len(text) <= 4000 => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new("Use up to 4,000 characters for a note.")),
    }
}

/// The text of a task update, trimmed.
pub fn update_text_field(value: &Value) -> Result<String> {
    let Some(text) = value.as_str() else { return Err(Error::new("Write an update first.")) };
    let trimmed = js::trim(text);
    if trimmed.is_empty() {
        return Err(Error::new("Write an update first."));
    }
    if js::len(trimmed) > MAX_TASK_UPDATE_CHARS {
        return Err(Error::new("Use up to 4,000 characters for a task update."));
    }
    Ok(trimmed.to_owned())
}

/// A target date: `YYYY-MM-DD`. Undefined stays undefined (`None`), and an empty date or null is "none" (`Some(None)`).
pub fn target_date_field(value: Option<&Value>) -> Result<Option<Option<String>>> {
    let Some(value) = value else { return Ok(None) };
    if value.is_null() || value.as_str() == Some("") {
        return Ok(Some(None));
    }
    let ok = value.as_str().map(js::trim).filter(|text| {
        let b = text.as_bytes();
        b.len() == 10 && b.iter().enumerate().all(|(i, c)| if i == 4 || i == 7 { *c == b'-' } else { c.is_ascii_digit() })
    });
    match ok {
        Some(text) => Ok(Some(Some(text.to_owned()))),
        None => Err(Error::new("Use YYYY-MM-DD for targetDate.")),
    }
}

/// `textField` of a panel's checks: text that has to be there, trimmed, up to `max`.
pub fn text_field(value: &Value, max: usize, name: &str) -> Result<String> {
    match value.as_str() {
        Some(text) if !js::trim(text).is_empty() && js::len(text) <= max => Ok(js::trim(text).to_owned()),
        _ => Err(Error::new(format!("Invalid {name}"))),
    }
}

/// Whether a task is waiting for a person (rather than an orchestrating creator bot).
pub fn task_needs_person(task: &Value, person: &str, team_context: &bk_team::task_roles::TaskContext) -> bool {
    bk_team::task_roles::task_needs_specific_person(Some(task), person, team_context)
}

/// Whether a move between lanes is allowed by `move`. Only Botkins puts a task in working.
pub fn allowed_transition(from: &str, to: &str) -> bool {
    if to == "working" || from == "working" {
        return false;
    }
    if from == to || to == "archived" {
        return true;
    }
    if from == "archived" {
        return to == "ready" || to == "later";
    }
    LANES.contains(&to)
}

/// A short line-level diff of a task's details, so a live steer sends only what changed.
pub fn format_details_diff(prev: &str, next: &str, max_chars: usize) -> String {
    let a_raw = prev.replace("\r\n", "\n");
    let b_raw = next.replace("\r\n", "\n");
    if a_raw == b_raw {
        return String::new();
    }
    // `slice(0, maxChars - 16)` counts from the end when that is negative.
    let cut_to = |text: String| -> String {
        let len = js::len(&text);
        if len <= max_chars {
            return text;
        }
        let end = max_chars as i64 - 16;
        let end = if end < 0 { (len as i64 + end).max(0) } else { end } as usize;
        format!("{}\n… (truncated)", js::slice(&text, 0, end))
    };
    if js::trim(&a_raw).is_empty() {
        let added = b_raw.split('\n').map(|line| format!("+ {line}")).collect::<Vec<_>>().join("\n");
        return cut_to(added);
    }
    if js::trim(&b_raw).is_empty() {
        return "Details cleared.".into();
    }
    let a: Vec<&str> = a_raw.split('\n').collect();
    let b: Vec<&str> = b_raw.split('\n').collect();
    let mut start = 0;
    while start < a.len() && start < b.len() && a[start] == b[start] {
        start += 1;
    }
    let mut end_a = a.len() as i64 - 1;
    let mut end_b = b.len() as i64 - 1;
    while end_a >= start as i64 && end_b >= start as i64 && a[end_a as usize] == b[end_b as usize] {
        end_a -= 1;
        end_b -= 1;
    }
    let mid_a = &a[start..(end_a + 1) as usize];
    let mid_b = &b[start..(end_b + 1) as usize];
    let mut ops: Vec<(char, &str)> = Vec::new();
    if mid_a.len() * mid_b.len() <= 200_000 {
        let (m, n) = (mid_a.len(), mid_b.len());
        let mut dp = vec![vec![0u32; n + 1]; m + 1];
        for i in (0..m).rev() {
            for j in (0..n).rev() {
                dp[i][j] = if mid_a[i] == mid_b[j] { dp[i + 1][j + 1] + 1 } else { dp[i + 1][j].max(dp[i][j + 1]) };
            }
        }
        let (mut i, mut j) = (0, 0);
        while i < m && j < n {
            if mid_a[i] == mid_b[j] {
                ops.push(('=', mid_a[i]));
                i += 1;
                j += 1;
            } else if dp[i + 1][j] >= dp[i][j + 1] {
                ops.push(('-', mid_a[i]));
                i += 1;
            } else {
                ops.push(('+', mid_b[j]));
                j += 1;
            }
        }
        while i < m {
            ops.push(('-', mid_a[i]));
            i += 1;
        }
        while j < n {
            ops.push(('+', mid_b[j]));
            j += 1;
        }
    } else {
        ops.extend(mid_a.iter().map(|line| ('-', *line)));
        ops.extend(mid_b.iter().map(|line| ('+', *line)));
    }
    let mut out: Vec<String> = Vec::new();
    if start > 0 {
        out.push(format!("  {}", a[start - 1]));
    }
    let mut unchanged_run = 0;
    for k in 0..ops.len() {
        let (kind, line) = ops[k];
        if kind == '=' {
            unchanged_run += 1;
            let next_changed = k + 1 < ops.len() && ops[k + 1].0 != '=';
            if unchanged_run == 1 {
                out.push(format!("  {line}"));
            } else if next_changed {
                if unchanged_run > 2 {
                    out.push("  ...".into());
                }
                out.push(format!("  {line}"));
            }
        } else {
            unchanged_run = 0;
            out.push(format!("{kind} {line}"));
        }
    }
    if ((end_a + 1) as usize) < a.len() {
        out.push(format!("  {}", a[(end_a + 1) as usize]));
    }
    let joined = out.join("\n");
    let joined = js::trim(&joined);
    if joined.is_empty() {
        return String::new();
    }
    cut_to(joined.to_owned())
}

/// A task's own model, shape-checked: `{ provider, model, source?, reasoningEffort? }`.
pub fn task_model_field(value: &Value) -> Result<Value> {
    if !value.is_object() {
        return Err(Error::new("A task's model is { provider, model }."));
    }
    let text =
        |x: &Value, max: usize| -> Option<String> { x.as_str().filter(|s| !js::trim(s).is_empty() && js::len(s) <= max).map(|s| js::trim(s).to_owned()) };
    let (Some(model), Some(provider)) = (text(value.at("model"), 200), text(value.at("provider"), 60)) else {
        return Err(Error::new("A task's model is { provider, model }."));
    };
    if provider == "botkins-router" {
        return Err(Error::new("Give a task a real model, or leave model out for the Botkins Router to pick."));
    }
    let mut out = bk_base::json!({"provider": provider, "model": model});
    if let Some(source) = text(value.at("source"), 60) {
        bk_base::JsonMut::put(&mut out, "source", source);
    }
    if let Some(effort) = text(value.at("reasoningEffort"), 20) {
        bk_base::JsonMut::put(&mut out, "reasoningEffort", effort);
    }
    Ok(out)
}
