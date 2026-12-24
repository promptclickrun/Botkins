//! Factory polish on the computer ("task-factory-v1"): pipeline throughput and stuck tasks, the
//! person's saved task filters, and whom a task newly waits on (for the Inbox push).
//!
//! Follows mobile/link-host/task-factory.mjs. The window and the phone show the same rules.

use bk_base::{Error, Map, Result, Value, js, json::number, now_ms};

use crate::{
    dynamic::{D, put_defined, string_of, unique},
    task_roles::{Actor, TaskContext, task_assignee, task_needs_specific_person, task_reviewers},
};

/// Capability for the task factory.
pub const TASK_FACTORY_CAPABILITY: &str = "task-factory-v1";
/// A task with no change for this long is stuck.
pub const STUCK_AFTER_MS: f64 = 24.0 * 3_600_000.0;
/// Window for cycle time.
pub const CYCLE_WINDOW_MS: f64 = 30.0 * 86_400_000.0;
/// Window for throughput.
pub const THROUGHPUT_WINDOW_MS: f64 = 7.0 * 86_400_000.0;
/// Most saved filters.
pub const MAX_SAVED_FILTERS: usize = 24;
/// Longest filter name, in UTF-16 units.
pub const MAX_FILTER_NAME: usize = 40;
/// Lane id for tasks with no lane.
pub const NO_LANE: &str = "__none";

const PRIORITIES: [&str; 4] = ["urgent", "high", "normal", "low"];
const STATUSES: [&str; 6] = ["later", "ready", "working", "review", "blocked", "done"];

/// The filters every person has.
pub fn builtin_task_filters() -> Value {
    bk_base::json!([
        { "id": "builtin:mine", "name": "Assigned to me", "builtin": true, "filter": { "assignee": "me" } },
        { "id": "builtin:review", "name": "Waiting on review", "builtin": true, "filter": { "stages": ["review"] } },
        { "id": "builtin:stuck", "name": "Stuck", "builtin": true, "filter": { "stuck": true } },
        { "id": "builtin:unassigned", "name": "Unassigned", "builtin": true, "filter": { "assignee": "none" } },
        { "id": "builtin:urgent", "name": "High and urgent", "builtin": true, "filter": { "priorities": ["high", "urgent"] } },
    ])
}

fn median(values: &[f64]) -> f64 {
    if values.is_empty() {
        return 0.0;
    }
    let mut sorted = values.to_vec();
    sorted.sort_by(f64::total_cmp);
    let mid = sorted.len() >> 1;
    if sorted.len() % 2 == 1 { sorted[mid] } else { js::round((sorted[mid - 1] + sorted[mid]) / 2.0) }
}

/// `Number(value)` where a missing value is not a number.
fn num(value: D) -> f64 {
    value.0.map_or(f64::NAN, js::to_number)
}

/// When a done task was finished: the last time it left a stage, else when it was last changed.
/// Nothing for a task that is not done. A missing time is not a number.
pub fn done_at(task: Option<&Value>) -> Option<f64> {
    let task = D(task);
    if !task.g("status").is_str("done") {
        return None;
    }
    let exits: Vec<f64> = task
        .g("stageHistory")
        .list()
        .iter()
        .map(|visit| if D::of(visit).g("exitedAt").nullish() { 0.0 } else { num(D::of(visit).g("exitedAt")) })
        .filter(|exit| *exit > 0.0)
        .collect();
    Some(if exits.is_empty() { num(task.g("updatedAt")) } else { exits.into_iter().fold(f64::NEG_INFINITY, f64::max) })
}

/// The stage a task is in now: the last visit that has no exit.
pub fn current_visit(task: Option<&Value>) -> Option<&Value> {
    D(task).g("stageHistory").list().iter().rev().find(|visit| !D::of(visit).g("exitedAt").truthy())
}

/// When "now" is, and how long is too long.
#[derive(Clone, Copy, Debug)]
pub struct Timing {
    /// The current time, in milliseconds.
    pub now: f64,
    /// How long without change counts as stuck.
    pub stuck_ms: f64,
}

impl Default for Timing {
    fn default() -> Self {
        Self { now: now_ms() as f64, stuck_ms: STUCK_AFTER_MS }
    }
}

/// Whether a task is stuck: blocked, at a gate past `stuck_ms`, or in one stage past `stuck_ms`.
/// Answers `{ task, reason, forMs, stageName? }`.
pub fn stuck_of(task: Option<&Value>, timing: Timing) -> Option<Value> {
    let task_d = D(task);
    if !task_d.truthy() || task_d.g("kind").is_str("epic") || ["done", "archived", "later"].iter().any(|status| task_d.g("status").is_str(status)) {
        return None;
    }
    let visit = current_visit(task).map(D::of);
    let since = match visit.map(|visit| visit.g("enteredAt")) {
        Some(entered) if !entered.nullish() => num(entered),
        _ => num(task_d.g("updatedAt")),
    };
    let build = |reason: &str, for_ms: f64| {
        let mut out = Map::new();
        out.insert("task".into(), task.cloned().unwrap_or(Value::Null));
        out.insert("reason".into(), reason.into());
        out.insert("forMs".into(), number(for_ms));
        if let Some(visit) = visit {
            put_defined(&mut out, "stageName", visit.g("name"));
        }
        Value::Object(out)
    };
    if task_d.g("status").is_str("blocked") {
        let waited = timing.now - num(task_d.g("updatedAt"));
        // `Math.max(0, NaN)` is NaN.
        return Some(build("blocked", if waited.is_nan() { waited } else { waited.max(0.0) }));
    }
    if task_d.g("gate").truthy() && timing.now - num(task_d.g("gate").g("since")) >= timing.stuck_ms {
        return Some(build("gate", timing.now - num(task_d.g("gate").g("since"))));
    }
    if task_d.g("status").is_str("ready") && visit.is_none() {
        return None;
    }
    if timing.now - since >= timing.stuck_ms {
        return Some(build("idle", timing.now - since));
    }
    None
}

/// The windows `factory_stats` counts over.
#[derive(Clone, Debug)]
pub struct StatsOptions<'a> {
    /// Clock and time zone.
    pub timing: Timing,
    /// Window for cycle time.
    pub cycle_window_ms: f64,
    /// Window for throughput.
    pub throughput_window_ms: f64,
    /// The pipeline's stages, `{ id, name }`, so they are listed in its order.
    pub stage_order: &'a [Value],
}

impl Default for StatsOptions<'_> {
    fn default() -> Self {
        Self { timing: Timing::default(), cycle_window_ms: CYCLE_WINDOW_MS, throughput_window_ms: THROUGHPUT_WINDOW_MS, stage_order: &[] }
    }
}

/// Throughput, cycle time per stage, lead time and stuck tasks over `tasks`.
pub fn factory_stats(tasks: &[Value], options: &StatsOptions) -> Value {
    let Timing { now, .. } = options.timing;
    let (mut open, mut done, mut previous) = (0, 0, 0);
    let mut durations: Vec<(Option<Value>, Value, Vec<f64>)> = Vec::new();
    for stage in options.stage_order {
        let stage = D::of(stage);
        durations.push((stage.g("id").0.cloned(), stage.g("name").0.cloned().unwrap_or(Value::Null), Vec::new()));
    }
    let mut leads: Vec<f64> = Vec::new();
    let mut stuck: Vec<Value> = Vec::new();
    for task in tasks {
        let task_d = D::of(task);
        if !task_d.truthy() || task_d.g("kind").is_str("epic") || task_d.g("status").is_str("archived") {
            continue;
        }
        let finished = done_at(Some(task));
        match finished {
            None => open += 1,
            Some(finished) if now - finished <= options.throughput_window_ms => done += 1,
            Some(finished) if now - finished <= 2.0 * options.throughput_window_ms => previous += 1,
            Some(_) => {}
        }
        for visit in task_d.g("stageHistory").list() {
            let visit = D::of(visit);
            let (entered, exited) = (num(visit.g("enteredAt")), num(visit.g("exitedAt")));
            if !visit.g("exitedAt").truthy() || now - exited > options.cycle_window_ms || exited < entered {
                continue;
            }
            let stage = visit.g("stageId").0;
            let at = durations.iter().position(|(id, _, _)| id.as_ref() == stage);
            let at = at.unwrap_or_else(|| {
                durations.push((stage.cloned(), visit.g("name").0.cloned().unwrap_or(Value::Null), Vec::new()));
                durations.len() - 1
            });
            durations[at].2.push(exited - entered);
        }
        let first = task_d.g("stageHistory").at(0).g("enteredAt");
        if let Some(finished) = finished
            && first.truthy()
            && now - finished <= options.cycle_window_ms
            && finished >= num(first)
        {
            leads.push(finished - num(first));
        }
        if let Some(entry) = stuck_of(Some(task), options.timing) {
            stuck.push(entry);
        }
    }
    let stages: Vec<Value> = durations
        .iter()
        .filter(|(_, _, values)| !values.is_empty())
        .map(|(id, name, values)| {
            bk_base::json!({
                "stageId": id.clone().unwrap_or(Value::Null),
                "name": name,
                "visits": values.len(),
                "medianMs": number(median(values)),
                "averageMs": number(js::round(values.iter().sum::<f64>() / values.len() as f64)),
            })
        })
        .collect();
    let rank = |entry: &Value| match D::of(entry).g("reason").str() {
        Some("blocked") => 0.0,
        Some("gate") => 1.0,
        _ => 2.0,
    };
    let for_ms = |entry: &Value| num(D::of(entry).g("forMs"));
    stuck.sort_by(|a, b| {
        let by_rank = rank(a) - rank(b);
        let order = if by_rank != 0.0 { by_rank } else { for_ms(b) - for_ms(a) };
        order.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    bk_base::json!({
        "open": open,
        "throughput": { "done": done, "previous": previous, "windowMs": number(options.throughput_window_ms) },
        "stages": stages,
        "leadMedianMs": if leads.is_empty() { Value::Null } else { number(median(&leads)) },
        "stuck": stuck,
    })
}

fn actor_ok(value: D) -> bool {
    match value.str() {
        Some("me" | "none") => true,
        Some(text) => {
            let rest = text.strip_prefix("bot:").or_else(|| text.strip_prefix("person:"));
            rest.is_some_and(|rest| (1..=120).contains(&js::len(rest)) && !rest.chars().any(js::is_space))
        }
        None => false,
    }
}

fn id_ok(value: D) -> bool {
    value.str().is_some_and(|id| !id.is_empty() && js::len(id) <= 160)
}

/// A saved filter, with what it does not understand left out.
pub fn clean_task_filter(raw: Option<&Value>) -> Value {
    let raw = D(raw);
    let filter = if raw.truthy() && raw.object_like() { raw } else { D::undefined() };
    let mut out = Map::new();
    for (key, check) in [("project", id_ok as fn(D) -> bool), ("epic", id_ok), ("assignee", actor_ok), ("reviewer", actor_ok)] {
        if check(filter.g(key)) {
            put_defined(&mut out, key, filter.g(key));
        }
    }
    if let Some(stages) = filter.g("stages").arr() {
        let stages: Vec<Value> = unique(&stages.iter().filter(|stage| id_ok(D::of(stage))).cloned().collect::<Vec<_>>()).into_iter().take(16).collect();
        if !stages.is_empty() {
            out.insert("stages".into(), Value::Array(stages));
        }
    }
    if let Some(priorities) = filter.g("priorities").arr() {
        let priorities: Vec<Value> =
            unique(&priorities.iter().filter(|priority| priority.as_str().is_some_and(|priority| PRIORITIES.contains(&priority))).cloned().collect::<Vec<_>>());
        if !priorities.is_empty() {
            out.insert("priorities".into(), Value::Array(priorities));
        }
    }
    if filter.g("stuck").is_true() {
        out.insert("stuck".into(), true.into());
    }
    if filter.g("blocked").is_true() {
        out.insert("blocked".into(), true.into());
    }
    Value::Object(out)
}

/// The saved filters as read from anywhere: never fails, drops what isn't a filter.
pub fn clean_saved_filters(raw: Option<&Value>) -> Vec<Value> {
    let Some(items) = D(raw).arr() else {
        return Vec::new();
    };
    let mut seen: Vec<&str> = Vec::new();
    let mut out = Vec::new();
    for item in items {
        let item = D::of(item);
        if !item.truthy() || !item.object_like() {
            continue;
        }
        let id = item.g("id");
        let Some(id_text) = id.str().filter(|_| id_ok(id)) else {
            continue;
        };
        if id_text.starts_with("builtin:") || seen.contains(&id_text) {
            continue;
        }
        let label = item.g("name").str().map(|name| js::head(&js::one_line(name), MAX_FILTER_NAME).to_owned()).unwrap_or_default();
        if label.is_empty() {
            continue;
        }
        seen.push(id_text);
        out.push(bk_base::json!({ "id": id_text, "name": label, "filter": clean_task_filter(item.g("filter").0) }));
        if out.len() >= MAX_SAVED_FILTERS {
            break;
        }
    }
    out
}

/// Checks the person's saved task filters (`settings.taskFilters`): a list of `{ id, name, filter }`.
/// Refuses a value that is not a list or is too long; drops bad entries.
pub fn task_filters_field(value: Option<&Value>) -> Result<Vec<Value>> {
    let value = D(value);
    if value.nullish() {
        return Ok(Vec::new());
    }
    if value.arr().is_none_or(|items| items.len() > MAX_SAVED_FILTERS * 2) {
        return Err(Error::new("Invalid saved task filters"));
    }
    if js::len(&js::stringify(value.0.unwrap_or(&Value::Null))) > 64_000 {
        return Err(Error::new("Saved task filters are too large"));
    }
    Ok(clean_saved_filters(value.0))
}

fn actor_matches(actor: D, want: &str, me: &str) -> bool {
    if want == "none" {
        return !actor.truthy();
    }
    if !actor.truthy() {
        return false;
    }
    if want == "me" {
        return actor.g("kind").is_str("person") && (actor.g("id").is_str(me) || (me == "owner" && actor.g("id").is_str("person")));
    }
    format!("{}:{}", string_of(actor.g("kind")), string_of(actor.g("id"))) == want
}

/// The reviewers of a task, when the host knows them better than the task does.
pub type Reviewers<'a> = &'a dyn Fn(&Value) -> Vec<Actor>;

/// Who and when a filter is checked for.
pub struct FilterContext<'a> {
    /// Id of the person asking.
    pub me: &'a str,
    /// Clock and time zone.
    pub timing: Timing,
    /// The reviewers of a task, when they are not what `task_reviewers` says.
    pub reviewers_of: Option<Reviewers<'a>>,
}

impl Default for FilterContext<'_> {
    fn default() -> Self {
        Self { me: "owner", timing: Timing::default(), reviewers_of: None }
    }
}

/// Whether a task passes a filter (the same rules as the window's `matchesTaskFilter`).
pub fn matches_task_filter(task: Option<&Value>, filter: &Value, context: &FilterContext) -> bool {
    let (task_d, filter) = (D(task), D::of(filter));
    if !task_d.truthy() || task_d.g("kind").is_str("epic") {
        return false;
    }
    if filter.g("project").truthy() {
        let project = filter.g("project");
        let differs = if project.is_str(NO_LANE) { task_d.g("projectId").truthy() } else { task_d.g("projectId") != project };
        if differs {
            return false;
        }
    }
    if filter.g("epic").truthy() {
        let epic = filter.g("epic");
        let differs = if epic.is_str(NO_LANE) { task_d.g("parentId").truthy() } else { task_d.g("parentId") != epic };
        if differs {
            return false;
        }
    }
    if filter.g("assignee").truthy() {
        let assignee = task_assignee(task).map(|actor| actor.to_value());
        if !actor_matches(D(assignee.as_ref()), &string_of(filter.g("assignee")), context.me) {
            return false;
        }
    }
    if filter.g("reviewer").truthy() {
        let reviewers: Vec<Actor> = match (context.reviewers_of, task) {
            (Some(reviewers_of), Some(task)) => reviewers_of(task),
            _ => task_reviewers(task, &TaskContext::default()),
        };
        let want = string_of(filter.g("reviewer"));
        let ok = if want == "none" {
            reviewers.is_empty()
        } else {
            reviewers.iter().any(|reviewer| actor_matches(D(Some(&reviewer.to_value())), &want, context.me))
                || (want == "me" && task_d.g("gate").g("waitingOn").list().iter().any(|actor| actor_matches(D::of(actor), "me", context.me)))
        };
        if !ok {
            return false;
        }
    }
    if filter.g("stages").has_len() {
        let any = filter.g("stages").list().iter().any(|stage| match stage.as_str() {
            Some(stage) if STATUSES.contains(&stage) => task_d.g("status").is_str(stage),
            _ => task_d.g("stageId").0 == Some(stage),
        });
        if !any {
            return false;
        }
    }
    if filter.g("priorities").has_len() {
        let priority = if task_d.g("priority").nullish() { Value::from("normal") } else { task_d.g("priority").0.cloned().unwrap_or(Value::Null) };
        if !filter.g("priorities").includes(&priority) {
            return false;
        }
    }
    if filter.g("blocked").truthy() && !task_d.g("status").is_str("blocked") {
        return false;
    }
    if filter.g("stuck").truthy() && stuck_of(task, context.timing).is_none() {
        return false;
    }
    true
}

/// Why a task waits on a person, as a word: "blocked", "bring_in", "approval", "assigned" or "review".
pub fn wait_reason(task: Option<&Value>, person: &str, context: &TaskContext) -> Option<&'static str> {
    if !task_needs_specific_person(task, person, context) {
        return None;
    }
    let task = D(task);
    if task.g("status").is_str("blocked") {
        return Some("blocked");
    }
    if task.g("status").is_str("review") {
        let gate = task.g("gate");
        return Some(if gate.g("reason").is_str("bring_in") {
            "bring_in"
        } else if gate.g("kind").is_str("person_approval") || gate.g("reason").is_str("setup") {
            "approval"
        } else if gate.g("reason").is_str("work") {
            "assigned"
        } else {
            "review"
        });
    }
    Some("assigned")
}

/// One person a task newly waits on.
#[derive(Clone, Debug, PartialEq)]
pub struct InboxWait {
    /// The task, the person, the reason and the stage: the same wait is told once, and a new one (sent back, the next gate) again.
    pub key: String,
    /// Id of the task, as the host stored it.
    pub task_id: Option<Value>,
    /// Id of the person.
    pub person: String,
    /// Why the person is asked.
    pub reason: &'static str,
}

/// The people each task newly waits on. `people` is every person who may be told: "owner" and the member ids.
pub fn inbox_waits<'a>(tasks: &[Value], people: &[&str], opts_for: Option<&dyn Fn(&Value) -> TaskContext<'a>>) -> Vec<InboxWait> {
    let mut out = Vec::new();
    for task in tasks {
        let task_d = D::of(task);
        if !task_d.truthy() || task_d.g("kind").is_str("epic") || task_d.g("status").is_str("done") || task_d.g("status").is_str("archived") {
            continue;
        }
        for person in people {
            let context = opts_for.map(|opts_for| opts_for(task)).unwrap_or_default();
            let Some(reason) = wait_reason(Some(task), person, &context) else {
                continue;
            };
            // The owner is told of blocked tasks by the turn's own failure alert; a member only of their own.
            if reason == "blocked" && *person == "owner" {
                continue;
            }
            let part = |value: D| if value.nullish() { String::new() } else { string_of(value) };
            let stage = if task_d.g("stageId").nullish() { task_d.g("status") } else { task_d.g("stageId") };
            let since = task_d.g("gate").g("since");
            let key =
                [part(task_d.g("id")), (*person).to_owned(), reason.to_owned(), part(stage), if since.nullish() { String::new() } else { string_of(since) }]
                    .join(" ");
            out.push(InboxWait { key, task_id: task_d.g("id").0.cloned(), person: (*person).to_owned(), reason });
        }
    }
    out
}

/// A task wait's notification title.
pub fn wait_title(reason: &str) -> &'static str {
    match reason {
        "review" => "Ready for your review",
        "approval" => "Waiting for your approval",
        "bring_in" => "Ready to bring in",
        "assigned" => "Assigned to you",
        "blocked" => "Blocked",
        _ => "A task needs you",
    }
}
