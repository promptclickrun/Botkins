//! The rules of task pipelines that the computer, its window and the phone share: what a stage is,
//! the built-in pipelines, how stages are checked, and which stage a task is in.
//!
//! Follows mobile/link-host/task-pipelines.mjs ("task-pipelines-v1"). A pipeline is a JSON document
//! (a workflow in pipeline mode, or a built-in one) with `stages`.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};

pub const TASK_PIPELINES_CAPABILITY: &str = "task-pipelines-v1";
pub const PIPELINE_CALLS: [&str; 8] = [
    "taskPipelines",
    "saveTaskPipeline",
    "deleteTaskPipeline",
    "setProjectPipeline",
    "setProjectShipBypassRules",
    "setTaskPipeline",
    "moveTaskStage",
    "taskStageGate",
];
pub const STAGE_STATUSES: [&str; 5] = ["later", "ready", "working", "review", "done"];
pub const EXIT_GATES: [&str; 6] = ["auto", "person_approval", "reviewers_all", "reviewers_any", "checks_pass", "merged"];
/// What a stage does when a task enters it.
pub const ENTRY_ACTIONS: [&str; 4] = ["none", "run", "review", "ship"];
pub const STAGE_ACTORS: [&str; 3] = ["assignee", "orchestrator", "verifier"];
pub const RUN_WHERE: [&str; 2] = ["chat", "worktree"];
pub const SHIP_MODES: [&str; 2] = ["bring_in", "pr"];
pub const STAGE_OUTCOMES: [&str; 5] = ["passed", "sent_back", "failed", "moved", "skipped"];
pub const MAX_STAGES: usize = 12;
pub const MAX_STAGE_HISTORY: usize = 50;
pub const MAX_STAGE_PROMPT: usize = 8000;
pub const SOFTWARE_PIPELINE_ID: &str = "builtin:software";
pub const SOFTWARE_AUTONOMOUS_PIPELINE_ID: &str = "builtin:software-autonomous";

const SPEC_PROMPT: &str = "Write the acceptance criteria for this task: what must be true when it is done, as a short checklist a reviewer can verify. Do not build anything yet. Reply with the criteria only.";
const BUILD_PROMPT: &str = "Build this task in your git worktree so it meets the acceptance criteria. Commit your work on your branch. Finish with a short summary of what changed and how you checked it.";
const VERIFY_PROMPT: &str = "Verify this task: run the project's checks (tests, type checks, linters) in the worktree and test the acceptance criteria. Do not change code. End your reply with one line: \"Verdict: pass\" or \"Verdict: fail\", with the reason for a failure above it.";

fn builtin(id: &str, name: &str, description: &str, autonomous: bool) -> Value {
    let spec_gate = if autonomous { json!({"kind": "auto"}) } else { json!({"kind": "person_approval"}) };
    let ship_status = if autonomous { "working" } else { "review" };
    let ship_gate = if autonomous { json!({"kind": "auto", "sendBackTo": "build"}) } else { json!({"kind": "merged", "sendBackTo": "build"}) };
    json!({
        "id": id,
        "name": name,
        "description": description,
        "builtin": true,
        "mode": "pipeline",
        "stages": [
            {"id": "spec", "name": "Spec", "mappedStatus": "working", "entryAction": {"kind": "run", "actor": "orchestrator", "where": "chat", "prompt": SPEC_PROMPT}, "exitGate": spec_gate},
            {"id": "build", "name": "Build", "mappedStatus": "working", "entryAction": {"kind": "run", "actor": "assignee", "where": "worktree", "prompt": BUILD_PROMPT}, "exitGate": {"kind": "auto"}},
            {"id": "review", "name": "Review", "mappedStatus": "review", "entryAction": {"kind": "review"}, "exitGate": {"kind": "reviewers_all", "sendBackTo": "build"}},
            {"id": "verify", "name": "Verify", "mappedStatus": "review", "entryAction": {"kind": "run", "actor": "verifier", "where": "worktree", "prompt": VERIFY_PROMPT}, "exitGate": {"kind": "checks_pass", "sendBackTo": "build"}},
            {"id": "ship", "name": "Ship", "mappedStatus": ship_status, "entryAction": {"kind": "ship", "mode": "bring_in"}, "exitGate": ship_gate},
        ],
    })
}

static BUILTINS: LazyLock<Vec<Value>> = LazyLock::new(|| {
    vec![
        builtin(SOFTWARE_PIPELINE_ID, "Software", "Spec, Build in a git worktree, Review, Verify, Ship.", false),
        builtin(
            SOFTWARE_AUTONOMOUS_PIPELINE_ID,
            "Software (Autonomous)",
            "Spec, Build in a git worktree, Review, Verify, Ship without human approval gates.",
            true,
        ),
    ]
});

/// The built-in pipelines: "Software" and "Software (Autonomous)".
pub fn builtin_pipelines() -> &'static [Value] {
    &BUILTINS
}

/// Whether an id is a built-in pipeline's.
pub fn is_builtin(id: &str) -> bool {
    BUILTINS.iter().any(|pipeline| pipeline.text("id") == Some(id))
}

/// `String(value ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)`.
fn slug(value: &Value) -> String {
    let raw = if value.is_null() { String::new() } else { js::string(value) };
    let mut out = String::new();
    let mut dashing = false;
    for c in raw.to_lowercase().chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            if dashing {
                out.push('-');
                dashing = false;
            }
            out.push(c);
        } else if !out.is_empty() || dashing {
            dashing = true;
        }
    }
    // A leading run of other characters gives no dash and a trailing one is never written, as the trims do.
    js::head(&out, 40).to_owned()
}

/// Text without a NUL, trimmed and cut: what a stage keeps of a field.
fn text(value: &Value, max: usize) -> String {
    match value.as_str() {
        Some(text) if !text.contains('\0') => js::head(js::trim(text), max).to_owned(),
        _ => String::new(),
    }
}

/// One stage, checked. Refuses with a sentence when `strict`, else repairs what it can.
pub fn normalize_stage(raw: &Value, index: usize, strict: bool) -> Result<Value> {
    let fail = |message: &str| -> Result<()> { if strict { Err(Error::new(message)) } else { Ok(()) } };
    let empty = Value::Object(Map::new());
    let raw = if raw.is_object() {
        raw
    } else {
        fail("Each stage needs a name.")?;
        &empty
    };
    let name = text(raw.at("name"), 40);
    if name.is_empty() {
        fail("Each stage needs a name.")?;
    }
    let mut id = slug(raw.at("id"));
    if id.is_empty() {
        id = slug(&Value::from(name.as_str()));
    }
    if id.is_empty() {
        id = format!("stage-{}", index + 1);
    }
    let mapped = match raw.text("mappedStatus").filter(|status| STAGE_STATUSES.contains(status)) {
        Some(status) => status,
        None => {
            fail("A stage's lane is later, ready, working, review or done.")?;
            "working"
        }
    };
    let none = json!({"kind": "none"});
    let entry = if raw.at("entryAction").is_object() || raw.at("entryAction").is_array() { raw.at("entryAction") } else { &none };
    let kind = match entry.text("kind").filter(|kind| ENTRY_ACTIONS.contains(kind)) {
        Some(kind) => kind,
        None => {
            fail("A stage does none, run, review or ship when a task enters it.")?;
            "none"
        }
    };
    let mut action = Map::new();
    action.insert("kind".into(), kind.into());
    if kind == "run" {
        action.insert("actor".into(), entry.text("actor").filter(|actor| STAGE_ACTORS.contains(actor)).unwrap_or("assignee").into());
        action.insert("where".into(), entry.text("where").filter(|place| RUN_WHERE.contains(place)).unwrap_or("chat").into());
        let prompt = text(entry.at("prompt"), MAX_STAGE_PROMPT);
        if !prompt.is_empty() {
            action.insert("prompt".into(), prompt.into());
        }
        let bot = text(entry.at("botId"), 256);
        if !bot.is_empty() {
            action.insert("botId".into(), bot.into());
        }
    }
    if kind == "ship" {
        action.insert("mode".into(), entry.text("mode").filter(|mode| SHIP_MODES.contains(mode)).unwrap_or("bring_in").into());
        let prompt = text(entry.at("prompt"), MAX_STAGE_PROMPT);
        if !prompt.is_empty() {
            action.insert("prompt".into(), prompt.into());
        }
    }
    let gate_kind_value;
    let gate: &Value = if raw.at("exitGate").is_object() || raw.at("exitGate").is_array() {
        raw.at("exitGate")
    } else {
        gate_kind_value = json!({"kind": if raw.at("exitGate").is_string() { raw.at("exitGate").clone() } else { Value::from("auto") }});
        &gate_kind_value
    };
    let gate_kind = match gate.text("kind").filter(|kind| EXIT_GATES.contains(kind)) {
        Some(kind) => kind,
        None => {
            fail("A stage's gate is auto, person_approval, reviewers_all, reviewers_any, checks_pass or merged.")?;
            "auto"
        }
    };
    let mut exit = Map::new();
    exit.insert("kind".into(), gate_kind.into());
    let send_back = slug(gate.at("sendBackTo"));
    if !send_back.is_empty() {
        exit.insert("sendBackTo".into(), send_back.into());
    }
    let shown = if name.is_empty() { format!("Stage {}", index + 1) } else { name };
    Ok(json!({"id": id, "name": shown, "mappedStatus": mapped, "entryAction": action, "exitGate": exit}))
}

/// A pipeline's stages, checked: 1 to 12, unique ids, and send-backs that name an earlier stage.
pub fn normalize_stages(list: &Value, strict: bool) -> Result<Vec<Value>> {
    let items = match list.as_array().filter(|items| !items.is_empty()) {
        Some(items) => items.as_slice(),
        None if strict => refuse!("A pipeline needs at least one stage."),
        None => return Ok(Vec::new()),
    };
    let items = if items.len() > MAX_STAGES {
        if strict {
            refuse!("A pipeline has up to {MAX_STAGES} stages.");
        }
        &items[..MAX_STAGES]
    } else {
        items
    };
    let mut seen: Vec<String> = Vec::new();
    let mut stages = Vec::with_capacity(items.len());
    for (index, raw) in items.iter().enumerate() {
        let mut stage = normalize_stage(raw, index, strict)?;
        let base = stage.text("id").unwrap_or_default().to_owned();
        let mut id = base.clone();
        let mut n = 2;
        while seen.contains(&id) {
            id = format!("{base}-{n}");
            n += 1;
        }
        seen.push(id.clone());
        stage.as_object_mut().map(|stage| stage.insert("id".into(), id.into()));
        stages.push(stage);
    }
    for i in 0..stages.len() {
        let Some(back) = stages[i].at("exitGate").text("sendBackTo").map(str::to_owned) else { continue };
        let at = stages.iter().position(|stage| stage.text("id") == Some(back.as_str()));
        if at.is_none_or(|at| at >= i) {
            if strict {
                refuse!("“{}” can send work back only to an earlier stage.", stages[i].text("name").unwrap_or_default());
            }
            if let Some(gate) = stages[i].get_mut("exitGate").and_then(Value::as_object_mut) {
                gate.shift_remove("sendBackTo");
            }
        }
    }
    Ok(stages)
}

/// Whether a workflow is a task pipeline.
pub fn is_pipeline(workflow: &Value) -> bool {
    workflow.text("mode") == Some("pipeline") && workflow.at("stages").is_array()
}

/// Every pipeline a project can bind: the built-in ones, the computer's own, and the project's.
pub fn pipelines_for(workflows: &[Value], project: Option<&str>) -> Vec<Value> {
    let own = workflows.iter().filter(|wf| is_pipeline(wf) && (!wf.truthy("projectId") || project.is_none() || wf.text("projectId") == project));
    BUILTINS.iter().chain(own).cloned().collect()
}

/// A pipeline by id among the built-in ones and `workflows`.
pub fn find_pipeline(workflows: &[Value], id: &str) -> Option<Value> {
    if id.is_empty() {
        return None;
    }
    BUILTINS
        .iter()
        .find(|pipeline| pipeline.text("id") == Some(id))
        .or_else(|| workflows.iter().find(|wf| wf.text("id") == Some(id) && is_pipeline(wf)))
        .cloned()
}

/// The pipeline a task moves through: its own `pipelineId`, else its Epic's, else its project's default.
pub fn pipeline_id_of(task: &Value, tasks: &[Value], projects: &[Value]) -> Option<String> {
    if let Some(id) = task.filled("pipelineId") {
        return Some(id.to_owned());
    }
    if task.text("kind") == Some("epic") {
        return None;
    }
    let mut seen = vec![task.text("id").unwrap_or_default().to_owned()];
    let mut at = tasks.iter().find(|other| task.has("parentId") && other.text("id") == task.text("parentId"));
    while let Some(parent) = at {
        let id = parent.text("id").unwrap_or_default().to_owned();
        if seen.contains(&id) {
            break;
        }
        seen.push(id);
        if parent.text("kind") == Some("epic")
            && let Some(bound) = parent.filled("pipelineId")
        {
            return Some(bound.to_owned());
        }
        at = parent.filled("parentId").and_then(|next| tasks.iter().find(|other| other.text("id") == Some(next)));
    }
    let project = task.filled("projectId").and_then(|id| projects.iter().find(|project| project.text("id") == Some(id)));
    project.and_then(|project| project.filled("defaultPipelineId")).map(str::to_owned)
}

/// The stage a task is in: its `stageId`, else the first stage whose lane is its status.
pub fn stage_of(task: &Value, pipeline: &Value) -> Option<Value> {
    let stages = pipeline.list("stages");
    if stages.is_empty() {
        return None;
    }
    if let Some(own) = task.filled("stageId").and_then(|id| stages.iter().find(|stage| stage.text("id") == Some(id))) {
        return Some(own.clone());
    }
    let status = task.text("status").map(|status| if status == "blocked" { "working" } else { status });
    stages.iter().find(|stage| stage.text("mappedStatus") == status).or_else(|| if status == Some("done") { stages.last() } else { stages.first() }).cloned()
}

/// A stage's place: its index (-1 when there is none) and how many stages there are.
pub fn stage_index(pipeline: Option<&Value>, stage: &str) -> (i64, usize) {
    let stages = pipeline.map_or(&[][..], |pipeline| pipeline.list("stages"));
    let index = stages.iter().position(|each| each.text("id") == Some(stage)).map_or(-1, |index| index as i64);
    (index, stages.len())
}

/// The stage after `stage`, or nothing at the end.
pub fn next_stage(pipeline: &Value, stage: &str) -> Option<Value> {
    let (index, _) = stage_index(Some(pipeline), stage);
    if index < 0 { None } else { pipeline.list("stages").get(index as usize + 1).cloned() }
}

/// Where a stage sends work back to: its gate's `sendBackTo`, else the nearest earlier stage that runs a bot, else the one before.
pub fn send_back_stage(pipeline: &Value, stage: &str) -> Option<Value> {
    let (index, _) = stage_index(Some(pipeline), stage);
    if index <= 0 {
        return None;
    }
    let stages = pipeline.list("stages");
    let index = index as usize;
    if let Some(named) = stages[index].at("exitGate").filled("sendBackTo").and_then(|back| stages.iter().find(|each| each.text("id") == Some(back))) {
        return Some(named.clone());
    }
    for earlier in stages[..index].iter().rev() {
        if earlier.at("entryAction").text("kind") == Some("run") {
            return Some(earlier.clone());
        }
    }
    Some(stages[index - 1].clone())
}

fn line_start(text: &str, at: usize) -> bool {
    at == 0 || text[..at].chars().next_back().is_some_and(|c| matches!(c, '\n' | '\r' | '\u{2028}' | '\u{2029}'))
}

fn skip_space(text: &str, at: usize) -> usize {
    at + text[at..].len() - js::trim_start(&text[at..]).len()
}

fn word_after(text: &str, at: usize, word: &str) -> Option<usize> {
    let rest = &text[at..];
    let head = rest.get(..word.len())?;
    head.eq_ignore_ascii_case(word).then_some(at + word.len())
}

/// The verifier's verdict in its reply: "pass", "fail", or nothing when it gave none.
/// A line of `/^\s*verdict\s*:\s*(pass|passed|fail|failed)\b/im`.
pub fn verdict_of(reply: &str) -> Option<&'static str> {
    for at in (0..=reply.len()).filter(|&at| reply.is_char_boundary(at) && line_start(reply, at)) {
        let Some(after) = word_after(reply, skip_space(reply, at), "verdict") else { continue };
        let after = skip_space(reply, after);
        if !reply[after..].starts_with(':') {
            continue;
        }
        let after = skip_space(reply, after + 1);
        for word in ["pass", "passed", "fail", "failed"] {
            if let Some(end) = word_after(reply, after, word)
                && !reply[end..].chars().next().is_some_and(|c| c.is_ascii_alphanumeric() || c == '_')
            {
                return Some(if word.starts_with("pass") { "pass" } else { "fail" });
            }
        }
    }
    None
}

/// A gate in words, for a badge.
pub fn gate_label(gate: &Value) -> &'static str {
    let kind = gate.text("kind").or_else(|| gate.as_str());
    match kind {
        Some("person_approval") => "A person approves",
        Some("reviewers_all") => "All reviewers approve",
        Some("reviewers_any") => "Any reviewer approves",
        Some("checks_pass") => "Checks pass",
        Some("merged") => "Merged or brought in",
        _ => "Moves on by itself",
    }
}

/// A stage's entry action in words.
pub fn entry_label(action: &Value) -> String {
    match action.text("kind") {
        None | Some("none") => "Nothing runs".into(),
        Some("run") => {
            let who = match action.text("actor") {
                Some("orchestrator") => "Orchestrator",
                Some("verifier") => "Verifier",
                _ => "Assignee",
            };
            format!("{who}{}", if action.text("where") == Some("worktree") { " works in a git worktree" } else { " works in a chat" })
        }
        Some("ship") => if action.text("mode") == Some("pr") { "Open a pull request" } else { "Bring in the branch" }.into(),
        Some("review") => "Reviewers review".into(),
        Some(_) => "Nothing runs".into(),
    }
}

/// The Board's lanes for a pipeline: one per stage, in order, with its gate and the tasks in it. Done tasks go in a lane of their own.
pub fn pipeline_lanes(pipeline: &Value, tasks: &[Value]) -> Option<Vec<Value>> {
    let stages = pipeline.list("stages");
    if stages.is_empty() {
        return None;
    }
    let mut lanes: Vec<Value> = stages
        .iter()
        .map(|stage| {
            json!({"id": stage.at("id"), "name": stage.at("name"), "gate": stage.at("exitGate").at("kind"), "gateLabel": gate_label(stage.at("exitGate")), "mappedStatus": stage.at("mappedStatus"), "tasks": []})
        })
        .collect();
    let mut done = json!({"id": "done", "name": "Done", "gate": "auto", "gateLabel": "", "mappedStatus": "done", "tasks": []});
    for task in tasks {
        if task.text("kind") == Some("epic") || task.text("status") == Some("archived") {
            continue;
        }
        if task.text("status") == Some("done") {
            done.list_mut("tasks").push(task.clone());
            continue;
        }
        let Some(stage) = stage_of(task, pipeline) else { continue };
        if let Some(lane) = lanes.iter_mut().find(|lane| lane.at("id") == stage.at("id")) {
            lane.list_mut("tasks").push(task.clone());
        }
    }
    lanes.push(done);
    Some(lanes)
}

/// The progress strip for a task: each stage with its state ("done", "current", "waiting" or "upcoming"), and how long the task has been in it.
pub fn stage_progress(task: &Value, pipeline: &Value, now: i64) -> Vec<Value> {
    let stages = pipeline.list("stages");
    if stages.is_empty() {
        return Vec::new();
    }
    let current = stage_of(task, pipeline);
    let (index, _) = stage_index(Some(pipeline), current.as_ref().and_then(|stage| stage.text("id")).unwrap_or_default());
    let finished = task.text("status") == Some("done");
    stages
        .iter()
        .enumerate()
        .map(|(i, stage)| {
            let i = i as i64;
            let state = if finished || i < index {
                "done"
            } else if i == index {
                if task.at("gate").text("stageId") == stage.text("id") { "waiting" } else { "current" }
            } else {
                "upcoming"
            };
            let entry = task.list("stageHistory").iter().rev().find(|each| each.text("stageId") == stage.text("id"));
            let mut out = json!({"id": stage.at("id"), "name": stage.at("name"), "state": state, "gate": stage.at("exitGate").at("kind"), "gateLabel": gate_label(stage.at("exitGate"))});
            if let Some(entry) = entry {
                out.put("enteredAt", entry.at("enteredAt").clone());
                if entry.truthy("exitedAt") {
                    out.put("exitedAt", entry.at("exitedAt").clone());
                }
                if entry.truthy("outcome") {
                    out.put("outcome", entry.at("outcome").clone());
                }
                if state != "upcoming" && state != "done" {
                    let entered = entry.number("enteredAt").unwrap_or(0.0);
                    out.put("forMs", bk_base::json::number((now as f64 - entered).max(0.0)));
                }
            }
            out
        })
        .collect()
}

/// Whether a gate waits on this person.
pub fn gate_waits_on(task: &Value, person: &str) -> bool {
    task.at("gate").list("waitingOn").iter().any(|actor| actor.text("kind") == Some("person") && actor.text("id") == Some(person))
}

/// A gate that waits for a person to act (approve, send back, bring in).
pub fn gate_needs_person(task: &Value) -> bool {
    task.at("gate").list("waitingOn").iter().any(|actor| actor.text("kind") == Some("person"))
}
