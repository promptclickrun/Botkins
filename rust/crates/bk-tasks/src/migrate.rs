//! What a restart finds: tasks that were Working when Botkins closed, roles written in older fields, and the to-dos of projects
//! folded into tasks. All of it works on the state alone, as the host opens it.
//!
//! Follows the constructor, `migrateRoles`, `migrateProjectTodos` and `syncTodoTask` of desktop/desktop/tasks.mjs.

use bk_base::{Json, JsonMut, Value, js, json, now_ms, uuid};
use bk_state::{Docs, State};
use bk_team::task_roles::{TaskContext, default_person_id, task_reviewers};

use crate::{
    cx::{ancestor_epic_in, sync_handoff},
    ships::can_resume_ship_in,
    util::{find_task, id_of, is_bot, put_task, tasks},
};

/// Blocks the tasks a restart cut off, and mends the cards of parked ones.
///
/// A working task follows its recovered run through the normal completion listener. A task the person stopped keeps its idle grace
/// window across a restart unless it is already over.
pub(crate) fn restart(st: &mut State, stop_idle_ms: i64, now: i64) {
    let ids: Vec<String> = tasks(st).iter().map(|t| id_of(t).to_owned()).collect();
    let mut parked: Vec<Value> = Vec::new();
    for id in ids {
        let Some(mut task) = find_task(st, &id).cloned() else { continue };
        if task.text("status") == Some("later") {
            parked.push(task.clone());
        }
        if task.text("status") != Some("working") {
            continue;
        }
        let live = st
            .runs()
            .iter()
            .any(|run| (run.task_id.as_deref() == Some(id.as_str()) || run.extra.text("chatTaskId") == Some(id.as_str())) && run.status == "Working");
        if live || can_resume_ship_in(st, &task) {
            continue;
        }
        if task.at("externalDispatch").is_object() && !task.at("externalDispatch").truthy("settled") {
            continue;
        }
        if let Some(stopped) = task.at("stoppedAt").as_f64().filter(|_| !task.at("stoppedAt").is_null()) {
            if (now as f64) - stopped < stop_idle_ms as f64 {
                continue;
            }
            task.drop_field("stoppedAt");
            task.put("status", "blocked");
            task.put("problem", "Stopped");
        } else {
            task.put("status", "blocked");
            task.put("problem", "Botkins closed before this task finished.");
        }
        put_task(st, &task);
    }
    // An older origin run can still mark a parked task live. Repair it before either app reads the chat.
    if parked.is_empty() {
        return;
    }
    st.change_runs(
        |run| run.extra.list("taskHandoffs").iter().any(|handoff| parked.iter().any(|task| handoff.at("taskId") == task.at("id"))),
        |run| {
            for handoff in run.extra.list_mut("taskHandoffs") {
                if let Some(task) = parked.iter().find(|task| handoff.at("taskId") == task.at("id")) {
                    sync_handoff(task, handoff);
                }
            }
        },
    );
}

/// Puts the legacy role fields (`botId`, `orchestratorBotId`) onto Actor roles, once, and gives each task its reviewers.
pub(crate) fn migrate_roles(st: &mut State) {
    let ids: Vec<String> = tasks(st).iter().map(|t| id_of(t).to_owned()).collect();
    for id in ids {
        let Some(mut task) = find_task(st, &id).cloned() else { continue };
        let (had_assignee, had_orchestrator, had_reviewers) = (task.has("assignee"), task.has("orchestrator"), task.has("reviewers"));
        let epic = task.text("kind") == Some("epic");
        if !epic && !had_assignee && task.truthy("botId") {
            task.put("assignee", json!({"kind": "bot", "id": task.at("botId")}));
        }
        if !had_orchestrator && task.truthy("orchestratorBotId") {
            task.put("orchestrator", json!({"kind": "bot", "id": task.at("orchestratorBotId")}));
        }
        if !epic && !had_reviewers {
            let parent = ancestor_epic_in(st, &task);
            let project = task.filled("projectId").and_then(|id| st.doc(Docs::Projects, id)).cloned();
            let known = |id: &str| is_bot(st, id);
            let derived = task_reviewers(Some(&task), &TaskContext { epic: parent.as_ref(), project: project.as_ref(), is_bot: Some(&known) });
            if !derived.is_empty() {
                task.put("reviewers", Value::Array(derived.iter().map(|a| a.to_value()).collect()));
            }
        }
        put_task(st, &task);
    }
}

/// The task a to-do of a project folds into: `{ todoId, title, body, … }`, done or in Later.
fn folded(project: &Value, todo: &Value, now: i64) -> Option<Value> {
    let text = todo.text("text")?;
    let words = js::trim(text);
    if todo.at("id").is_null() || todo.at("id") == &Value::from("") || words.is_empty() {
        return None;
    }
    let title = js::head(words, 160);
    let details = if js::len(words) > 160 { words } else { "" };
    let created = todo.at("createdAt").as_f64().filter(|n| n.is_finite()).map_or(now, |n| n as i64);
    let updated = todo.at("doneAt").as_f64().filter(|n| n.is_finite()).map_or(created, |n| n as i64);
    Some(json!({
        "id": uuid(),
        "todoId": todo.at("id"),
        "title": title,
        "body": details,
        "botId": null,
        "priority": "normal",
        "status": if todo.truthy("done") { "done" } else { "later" },
        "createdBy": "person",
        "projectId": project.at("id"),
        "reviewers": [{"kind": "person", "id": default_person_id(None, None, Some(project))}],
        "createdAt": created,
        "updatedAt": updated,
    }))
}

/// Folds legacy `project.todos` into unassigned project tasks (done becomes done, open becomes later) linked by `todoId`, once.
/// Gives how many were made.
pub(crate) fn migrate_project_todos(st: &mut State) -> usize {
    let now = now_ms();
    let mut made = 0;
    let projects: Vec<Value> = st.docs(Docs::Projects).to_vec();
    for project in &projects {
        for todo in project.list("todos") {
            if !todo.is_object() || tasks(st).iter().any(|t| t.at("todoId") == todo.at("id") || t.at("id") == todo.at("id")) {
                continue;
            }
            let Some(task) = folded(project, todo, now) else { continue };
            st.docs_mut(Docs::Tasks).push(task);
            made += 1;
        }
    }
    made
}

/// Keeps a folded project to-do's task in step when a to-do is added, changed or deleted. `action` is "upsert" or "delete".
pub fn sync_todo_task(st: &mut State, project_id: &str, todo: &Value, action: &str) {
    if todo.at("id").is_null() || todo.at("id") == &Value::from("") {
        return;
    }
    let existing = tasks(st).iter().find(|t| t.at("todoId") == todo.at("id") && t.text("projectId") == Some(project_id)).cloned();
    if action == "delete" {
        if let Some(task) = existing.filter(|t| t.text("status") != Some("working")) {
            let id = id_of(&task).to_owned();
            st.docs_mut(Docs::Tasks).retain(|t| id_of(t) != id);
        }
        return;
    }
    let now = now_ms();
    let said = if todo.at("text").is_null() { String::new() } else { js::string(todo.at("text")) };
    let words = js::trim(&said);
    let title = js::head(words, 160).to_owned();
    let details = if js::len(words) > 160 { words.to_owned() } else { String::new() };
    if let Some(mut task) = existing {
        if !title.is_empty() {
            task.put("title", title);
        }
        if !details.is_empty() {
            task.put("body", details);
        }
        if todo.truthy("done") && task.text("status") != Some("done") {
            task.put("status", "done");
        } else if !todo.truthy("done") && task.text("status") == Some("done") {
            task.put("status", "later");
        }
        task.put("updatedAt", now);
        put_task(st, &task);
        return;
    }
    if title.is_empty() {
        return;
    }
    let project = st.doc(Docs::Projects, project_id).cloned();
    let task = json!({
        "id": uuid(),
        "todoId": todo.at("id"),
        "title": title,
        "body": details,
        "botId": null,
        "priority": "normal",
        "status": if todo.truthy("done") { "done" } else { "later" },
        "createdBy": "person",
        "projectId": project_id,
        "reviewers": [{"kind": "person", "id": default_person_id(None, None, project.as_ref())}],
        "createdAt": todo.at("createdAt").as_f64().filter(|n| n.is_finite()).map_or(now, |n| n as i64),
        "updatedAt": now,
    });
    st.docs_mut(Docs::Tasks).insert(0, task);
}
