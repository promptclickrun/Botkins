//! The in-chat plan: the `update_plan` tool's input checked and kept as `{ rows, dependencies }`
//! (`providers/shared/plan.mjs`). The shape is Botkins' own, so the chat's task list and the
//! keep-moving rules read it the same way for every harness.

use std::collections::{HashMap, HashSet};

use bk_base::{
    Json, js,
    json::{Map, Value, json},
};
use bk_proto::session::ToolCard;

/// Steps in one plan.
pub const PLAN_LIMIT: usize = 100;
const TEXT_LIMIT: usize = 300;
pub const PLAN_STATUSES: [&str; 3] = ["pending", "in_progress", "completed"];

/// What the model is told about the tool, after the harness's own instructions.
///
/// An update alone costs a whole model request. The last one is worth it: a turn that ends with open
/// steps gets another turn (`bk_talk::keep_moving`).
pub const PLAN_INSTRUCTIONS: &str = "For multi-step work, use update_plan for an in-chat progress checklist. It does not create or start Task Board jobs; use task_create for those. Skip simple questions and one-step tasks. Send all steps each time. Mark the current step in_progress and finished steps completed. Send each update in the same reply as the next step's tool calls. Only the last one, which completes the plan, may stand alone. List only real prerequisite step IDs in dependsOn; otherwise omit it. Leave steps open if a background worker will wake you to finish them. If you need the person's input or approval, say what you need.";

/// A step id as the model wrote it: a number or a trimmed text, else empty.
fn step_id(value: &Value) -> String {
    match value {
        Value::Number(number) => js::number(number.as_f64().unwrap_or(f64::NAN)),
        Value::String(text) => js::trim(text).to_owned(),
        _ => String::new(),
    }
}

/// The checked steps of a plan as normalized rows (with optional `dependsOn`), or what to fix.
pub fn checked_plan(input: &Value) -> Result<Vec<Value>, String> {
    let Some(steps) = input.at("steps").as_array() else {
        return Err("steps must be a list of { id, text, status }.".into());
    };
    if steps.len() > PLAN_LIMIT {
        return Err(format!("A plan holds up to {PLAN_LIMIT} steps."));
    }
    let mut seen = HashSet::new();
    let mut rows: Vec<Map> = Vec::new();
    for (index, step) in steps.iter().enumerate() {
        let id = step_id(step.at("id"));
        let text = step.text("text").map(js::one_line).unwrap_or_default();
        if id.is_empty() {
            return Err(format!("Step {} needs an id.", index + 1));
        }
        if !seen.insert(id.clone()) {
            return Err(format!("Step ids must be different: {id} is used twice."));
        }
        if text.is_empty() {
            return Err(format!("Step {id} needs text."));
        }
        let status = step.text("status").filter(|status| PLAN_STATUSES.contains(status));
        let Some(status) = status else {
            return Err(format!("Step {id} has status {}; use pending, in_progress or completed.", js::stringify(step.at("status"))));
        };
        let mut depends: Vec<String> = Vec::new();
        if step.has("dependsOn") {
            let Some(list) = step.at("dependsOn").as_array() else {
                return Err(format!("Step {id} dependsOn must be a list of step ids."));
            };
            for raw in list {
                let dep = step_id(raw);
                if dep.is_empty() {
                    return Err(format!("Step {id} has an empty dependency id."));
                }
                if dep == id {
                    return Err(format!("Step {id} cannot depend on itself."));
                }
                if !depends.contains(&dep) {
                    depends.push(dep);
                }
            }
        }
        let mut row = Map::new();
        row.insert("id".into(), id.into());
        row.insert("title".into(), js::head(&text, TEXT_LIMIT).into());
        row.insert("status".into(), status.into());
        if !depends.is_empty() {
            row.insert("dependsOn".into(), depends.into());
        }
        rows.push(row);
    }
    let by_id: HashMap<&str, &Map> = rows.iter().map(|row| (row.text("id").unwrap_or_default(), row)).collect();
    for row in &rows {
        for dep in row.texts("dependsOn") {
            if !by_id.contains_key(dep) {
                return Err(format!("Step {} depends on unknown step {dep}.", row.text("id").unwrap_or_default()));
            }
        }
    }
    // Explicit dependencies may not form a cycle: 1 = being visited, 2 = done.
    let mut state: HashMap<&str, u8> = HashMap::new();
    fn visit<'a>(id: &'a str, by_id: &HashMap<&'a str, &'a Map>, state: &mut HashMap<&'a str, u8>) -> Result<(), String> {
        state.insert(id, 1);
        for dep in by_id.get(id).map(|row| row.texts("dependsOn")).unwrap_or_default() {
            match state.get(dep) {
                Some(1) => return Err(format!("Plan dependencies cannot form a cycle ({id} -> {dep}).")),
                None | Some(0) => visit(dep, by_id, state)?,
                _ => {}
            }
        }
        state.insert(id, 2);
        Ok(())
    }
    for row in &rows {
        let id = row.text("id").unwrap_or_default();
        if state.get(id).copied().unwrap_or(0) == 0 {
            visit(id, &by_id, &mut state)?;
        }
    }
    Ok(rows.into_iter().map(Value::Object).collect())
}

/// A checked plan (or a stored `{ rows, dependencies }`) as Botkins' `session.todos()` shape.
pub fn to_todo_result(plan: &Value) -> Option<Value> {
    let source = match plan {
        Value::Array(rows) => rows,
        other => other.at("rows").as_array()?,
    };
    let mut rows = Vec::new();
    let mut dependencies: Vec<Value> = Vec::new();
    let mut seen: HashSet<(String, String)> = HashSet::new();
    let mut ids = HashSet::new();
    for step in source {
        if !step.truthy("id") {
            continue;
        }
        let id = js::string(step.at("id"));
        ids.insert(id.clone());
        let title = if step.at("title").is_null() { String::new() } else { js::string(step.at("title")) };
        let status = if step.at("status").is_null() { "pending".to_owned() } else { js::string(step.at("status")) };
        rows.push(json!({ "id": id, "title": title, "status": status }));
        for dep in step.list("dependsOn") {
            let target = js::string(dep);
            if !target.is_empty() && target != id && seen.insert((id.clone(), target.clone())) {
                dependencies.push(json!({ "todoId": id, "dependsOn": target }));
            }
        }
    }
    let listed = plan.at("dependencies").as_array().map_or(&[][..], Vec::as_slice);
    for dep in listed {
        let todo = if dep.truthy("todoId") { js::string(dep.at("todoId")) } else { String::new() };
        let target = if dep.truthy("dependsOn") { js::string(dep.at("dependsOn")) } else { String::new() };
        if !todo.is_empty()
            && !target.is_empty()
            && todo != target
            && ids.contains(&todo)
            && ids.contains(&target)
            && seen.insert((todo.clone(), target.clone()))
        {
            dependencies.push(json!({ "todoId": todo, "dependsOn": target }));
        }
    }
    Some(json!({ "rows": rows, "dependencies": dependencies }))
}

/// A stable text for noticing whether a plan really changed.
pub fn plan_signature(plan: &Value) -> String {
    to_todo_result(plan).map(|plan| js::stringify(&plan)).unwrap_or_default()
}

/// The `update_plan` tool's card.
pub fn update_plan_card() -> ToolCard {
    ToolCard {
        name: "update_plan".into(),
        description: format!(
            "Update this chat's in-turn progress checklist only; does not create, queue, or start Task Board jobs (use task_create for board tasks). Send the whole list of steps each time (up to {PLAN_LIMIT}), with each step's status: pending, in_progress or completed, and optional dependsOn step ids for real prerequisites (never invent dependencies). Send it in the same reply as the next step's tool calls. An empty list clears the plan."
        ),
        parameters: json!({
            "type": "object",
            "properties": {
                "steps": {
                    "type": "array",
                    "maxItems": PLAN_LIMIT,
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string", "description": "A short id that stays the same as the plan changes." },
                            "text": { "type": "string", "description": "What the step does." },
                            "status": { "type": "string", "enum": PLAN_STATUSES },
                            "dependsOn": { "type": "array", "items": { "type": "string" }, "description": "Optional ids of earlier steps that must finish before this step. Omit if none; never invent dependencies." }
                        },
                        "required": ["id", "text", "status"],
                        "additionalProperties": false
                    }
                },
                "explanation": { "type": "string", "description": "Optional: why the plan changed." }
            },
            "required": ["steps"],
            "additionalProperties": false
        }),
        defer: Some("never".into()),
        skip_permission: true,
        family: Some("projects".into()),
        ..ToolCard::default()
    }
}

/// What `update_plan` answers once the plan is saved.
pub fn saved_text(plan: &Value) -> String {
    let rows = plan.list("rows");
    let open = rows.iter().filter(|row| row.text("status") != Some("completed")).count();
    if rows.is_empty() {
        "Plan cleared.".into()
    } else {
        format!("Plan saved: {} {}, {open} open.", rows.len(), if rows.len() == 1 { "step" } else { "steps" })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_plan_is_checked_and_normalized() {
        let rows = checked_plan(&json!({ "steps": [
            { "id": 1, "text": "  write   it ", "status": "in_progress" },
            { "id": "b", "text": "ship", "status": "pending", "dependsOn": [1, "1", " 1 "] }
        ] }))
        .unwrap();
        assert_eq!(rows[0], json!({ "id": "1", "title": "write it", "status": "in_progress" }));
        assert_eq!(rows[1]["dependsOn"], json!(["1"]));
        let todo = to_todo_result(&Value::Array(rows)).unwrap();
        assert_eq!(todo["dependencies"], json!([{ "todoId": "b", "dependsOn": "1" }]));
    }

    #[test]
    fn what_is_wrong_is_said_the_javascript_way() {
        let wrong = |steps: Value| checked_plan(&json!({ "steps": steps })).unwrap_err();
        assert_eq!(checked_plan(&json!({})).unwrap_err(), "steps must be a list of { id, text, status }.");
        assert_eq!(wrong(json!([{ "id": "", "text": "x", "status": "pending" }])), "Step 1 needs an id.");
        assert_eq!(wrong(json!([{ "id": "a", "text": "x", "status": "done" }])), "Step a has status \"done\"; use pending, in_progress or completed.");
        assert_eq!(wrong(json!([{ "id": "a", "text": "x", "status": "pending", "dependsOn": ["a"] }])), "Step a cannot depend on itself.");
        assert_eq!(wrong(json!([{ "id": "a", "text": "x", "status": "pending", "dependsOn": ["z"] }])), "Step a depends on unknown step z.");
        assert_eq!(
            wrong(
                json!([{ "id": "a", "text": "x", "status": "pending", "dependsOn": ["b"] }, { "id": "b", "text": "y", "status": "pending", "dependsOn": ["a"] }])
            ),
            "Plan dependencies cannot form a cycle (b -> a)."
        );
    }

    #[test]
    fn saving_is_told_by_count() {
        assert_eq!(saved_text(&json!({ "rows": [{ "status": "pending" }] })), "Plan saved: 1 step, 1 open.");
        assert_eq!(saved_text(&json!({ "rows": [] })), "Plan cleared.");
    }
}
