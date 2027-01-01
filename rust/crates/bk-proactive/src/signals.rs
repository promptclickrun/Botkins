//! What Botkins itself can see that the person may need to hear of: failed routines and tasks, turns that stopped
//! part-way, tasks that wait for the person, and requests that nobody answered.
//!
//! Follows `signals` and its helpers in `proactive.mjs`. Each signal has a `key` that stays the same while the thing
//! does, so the gate raises it once. Pure: it is called with plain values, and `scope` says what the person may hear of.

use std::collections::{HashMap, HashSet};

use bk_base::{Json, Map, Value, js, json};
use bk_team::task_roles::{TaskContext, task_needs_specific_person};

use crate::learning::signal_pointer;

/// How old a thing must be before it counts: a task in Review or Blocked.
pub const TASK_WAIT: i64 = 4 * 60 * 60 * 1000;
/// How old an unanswered request must be before it counts.
pub const REQUEST_WAIT: i64 = 15 * 60 * 1000;
/// How long a failed run is raised for.
pub const RUN_WINDOW: i64 = 24 * 60 * 60 * 1000;

/// What a person may hear of: whether one run, task or request is theirs.
pub struct Scope<'a> {
    pub run: &'a dyn Fn(&Value) -> bool,
    pub task: &'a dyn Fn(&Value) -> bool,
    pub request: &'a dyn Fn(&Value) -> bool,
}

/// Whether a routine or task run ended needing the person: the app's own "Needs you", or a status that says it failed.
pub fn run_failed(run: &Value) -> bool {
    let status = run.text("status").unwrap_or_default();
    status == "Needs you" || ["failed", "error"].contains(&status.to_lowercase().as_str())
}

/// How many plan steps a turn left open when it stopped, or 0. The fields are optional: an older run has none.
pub fn open_steps(run: &Value) -> i64 {
    if run.flag("stoppedOpen") != Some(true) {
        return 0;
    }
    let open = run.at("plan").at("open");
    let count = match open {
        Value::Array(items) => items.len() as f64,
        other => js::to_number(other),
    };
    if count.is_finite() && count > 0.0 { count.floor() as i64 } else { 0 }
}

/// The newest run of each chat, by chat id: a turn that stopped is only worth raising while nothing came after it.
pub fn latest_runs(runs: &[Value]) -> Vec<(String, usize)> {
    let at = |run: &Value| run.whole("finished").or_else(|| run.whole("time")).unwrap_or(0);
    let mut latest: Vec<(String, usize)> = Vec::new();
    for (index, run) in runs.iter().enumerate() {
        let chat = js::string(run.at("chatId"));
        match latest.iter_mut().find(|(own, _)| *own == chat) {
            Some(held) if at(run) > at(&runs[held.1]) => held.1 = index,
            Some(_) => {}
            None => latest.push((chat, index)),
        }
    }
    latest
}

/// `String(value ?? "")`, cut to `limit` UTF-16 units.
fn clipped(value: &Value, limit: usize) -> String {
    if value.is_null() { String::new() } else { js::head(&js::string(value), limit).to_owned() }
}

/// Only a later successful attempt at the same work supersedes a failure. A different task in the same
/// chat, a partial completion or an inaccessible retry says nothing about it.
fn job(run: &Value) -> Option<(&str, &str)> {
    if let Some(task) = run.filled("taskId") {
        return Some(("", task));
    }
    Some((run.filled("chatId")?, run.filled("scheduleId")?))
}

/// The signals of a state. `keep` names keys the person asked to hear of again later, which outlive the day a run is
/// otherwise raised for; `revisiting` are the pointers of runs a review asked to look at again.
#[allow(clippy::too_many_arguments)]
pub fn signals(
    runs: &[Value],
    tasks: &[Value],
    requests: &[Value],
    watch: &[&str],
    now: i64,
    scope: &Scope,
    keep: &HashSet<String>,
    revisiting: &[String],
) -> Vec<Value> {
    let mut out = Vec::new();
    if watch.contains(&"runs") {
        let mut resolved = HashMap::new();
        for task in tasks {
            if task.text("status") == Some("done")
                && (scope.task)(task)
                && let (Some(id), Some(at)) = (task.filled("id"), task.whole("updatedAt"))
            {
                resolved.insert(("", id), at);
            }
        }
        for run in runs {
            if run.text("status") == Some("Completed")
                && !run.truthy("stoppedOpen")
                && let (Some(key), Some(at)) = (job(run), run.whole("finished"))
                && (scope.run)(run)
            {
                let latest = resolved.entry(key).or_default();
                *latest = (*latest).max(at);
            }
        }
        let latest = latest_runs(runs);
        let newest = |run: &Value, index: usize| latest.iter().find(|(chat, _)| *chat == js::string(run.at("chatId"))).is_some_and(|(_, at)| *at == index);
        for (index, run) in runs.iter().enumerate() {
            let open = open_steps(run);
            let failed = run_failed(run) && (!run.at("scheduleId").is_null() || bk_base::json::truthy(run.at("taskId")));
            if (!failed && open == 0) || !(scope.run)(run) {
                continue;
            }
            let key = format!("{}{}", if failed { "run:" } else { "stopped:" }, js::string(run.at("id")));
            let when = if run.at("finished").is_null() { run.at("time") } else { run.at("finished") };
            let Some(when) = bk_base::json::whole(when).filter(|when| *when > 0 && (*when as f64) <= 8.64e15) else { continue };
            if failed && job(run).and_then(|key| resolved.get(&key)).is_some_and(|at| *at > when) {
                continue;
            }
            let entity = if failed { if bk_base::json::truthy(run.at("taskId")) { "task" } else { "routine" } } else { "turn" };
            let requested = !revisiting.is_empty() && revisiting.contains(&signal_pointer(&json!({"signalMeta": {"entity": entity, "runId": run.at("id")}})));
            if requested && !newest(run, index) {
                continue;
            }
            if !requested && now - when > RUN_WINDOW && !keep.contains(&key) {
                continue;
            }
            let raw_title = clipped(run.at("title"), 100);
            let title = format!("“{raw_title}”");
            if failed {
                let detail = if bk_base::json::truthy(run.at("detail")) { clipped(run.at("detail"), 200) } else { String::new() };
                let needs = run.text("status") == Some("Needs you");
                let id = if run.at("taskId").is_null() { run.at("id") } else { run.at("taskId") };
                let mut meta = Map::new();
                meta.insert("entity".into(), entity.into());
                meta.insert("entityId".into(), js::string(if id.is_null() { &Value::Null } else { id }).into());
                meta.insert("runId".into(), clipped(run.at("id"), usize::MAX).into());
                meta.insert("title".into(), raw_title.clone().into());
                meta.insert("state".into(), (if needs { "needs_you" } else { "failed" }).into());
                if !detail.is_empty() {
                    meta.insert("detail".into(), detail.clone().into());
                }
                out.push(json!({
                    "key": key,
                    "when": when,
                    "text": format!("{}{title}{}{}", if bk_base::json::truthy(run.at("taskId")) { "Task " } else { "Routine " }, if needs { " needs the person" } else { " failed" }, if detail.is_empty() { ".".to_owned() } else { format!(": {detail}") }),
                    "signalMeta": Value::Object(meta),
                }));
            }
            // A turn that stopped part-way is raised only while it is the last thing that happened in its chat.
            else if newest(run, index) {
                out.push(json!({
                    "key": key,
                    "when": when,
                    "text": format!("A turn {title} stopped with {open} {} left of its plan.", if open == 1 { "step" } else { "steps" }),
                    "signalMeta": {"entity": "turn", "entityId": clipped(run.at("id"), usize::MAX), "runId": clipped(run.at("id"), usize::MAX), "title": raw_title, "state": "stopped", "openSteps": open},
                }));
            }
        }
    }
    if watch.contains(&"tasks") {
        for task in tasks {
            let status = task.text("status");
            let needs_person =
                status == Some("blocked") || (status == Some("review") && task_needs_specific_person(Some(task), "owner", &TaskContext::default()));
            let updated = task.at("updatedAt");
            if !needs_person || now - updated.as_i64().unwrap_or(0) < TASK_WAIT || !(scope.task)(task) {
                continue;
            }
            // A task with no time of its own cannot say how long it waited.
            let Some(since) = updated.as_i64() else { continue };
            let raw_title = clipped(task.at("title"), 100);
            let detail = if bk_base::json::truthy(task.at("problem")) { clipped(task.at("problem"), 200) } else { String::new() };
            let mut meta = Map::new();
            meta.insert("entity".into(), "task".into());
            meta.insert("entityId".into(), clipped(task.at("id"), usize::MAX).into());
            meta.insert("title".into(), raw_title.clone().into());
            meta.insert("state".into(), (if status == Some("review") { "review" } else { "blocked" }).into());
            if !detail.is_empty() {
                meta.insert("detail".into(), detail.clone().into());
            }
            out.push(json!({
                "key": format!("task:{}:{}:{}", js::string(task.at("id")), js::string(task.at("status")), js::string(updated)),
                "text": format!("Task “{raw_title}” has waited in {} since {}{}.", if status == Some("review") { "Review" } else { "Blocked" }, bk_base::time::iso(since), if detail.is_empty() { String::new() } else { format!(" ({detail})") }),
                "signalMeta": Value::Object(meta),
            }));
        }
    }
    if watch.contains(&"requests") {
        for request in requests {
            let asked = if request.at("time").is_null() { request.at("createdAt") } else { request.at("time") };
            if !(scope.request)(request) || (!asked.is_null() && now as f64 - js::to_number(asked) < REQUEST_WAIT as f64) {
                continue;
            }
            let raw_title = clipped(request.at("title"), 160);
            let kind = if request.text("kind") == Some("permission") { "approval" } else { "question" };
            out.push(json!({
                "key": format!("request:{}", js::string(request.at("id"))),
                "text": format!("A bot is waiting for the person to answer {}: {raw_title}", if kind == "approval" { "an approval" } else { "a question" }),
                "signalMeta": {"entity": "request", "entityId": clipped(request.at("id"), usize::MAX), "title": raw_title, "state": "waiting", "requestKind": kind},
            }));
        }
    }
    out
}
