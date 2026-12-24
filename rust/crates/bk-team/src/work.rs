//! What a member is sent of the work: tasks, projects, wiki pages, workflows and geofence routines.
//!
//! Follows mobile/link-host/team.mjs (the cuts), with the few helpers it uses from parts.mjs.

use bk_base::{Error, Map, Result, Value};

use crate::{
    dynamic::{D, put_defined, spread_without},
    roles::{allows, page_allowed, project_allowed, visible_d},
};

/// Whether a workflow is triggered by a place the owner's phone enters or leaves.
pub fn is_geofence_workflow(workflow: &Value) -> bool {
    D::of(workflow).g("nodes").list().iter().any(|node| D::of(node).g("kind").is_str("trigger") && D::of(node).g("triggerKind").is_str("geofence"))
}

/// Whether a chat belongs to a geofence routine.
pub fn is_geofence_routine_chat(chat: &Value) -> bool {
    D::of(chat).g("schedules").list().iter().any(|schedule| D::of(schedule).g("cadence").g("kind").is_str("geofence"))
}

/// A message as a member is sent it: without the owner's time zone and place, the geofence
/// trigger's prompt, or a plan only the host reads.
pub fn sanitize_message_for_member(message: &Value) -> Value {
    let message_d = D::of(message);
    if message_d.obj().is_none() {
        return message.clone();
    }
    let mut message = message.as_object().cloned().unwrap_or_default();
    if D::of(&Value::Object(message.clone())).g("a2uiSurfaces").list().iter().any(|surface| D::of(surface).g("hostPlan").truthy()) {
        let kept: Vec<Value> = D(message.get("a2uiSurfaces")).list().iter().filter(|surface| !D::of(surface).g("hostPlan").truthy()).cloned().collect();
        message.insert("a2uiSurfaces".into(), Value::Array(kept));
    }
    let has_tz = message.contains_key("tz");
    let has_location = message.contains_key("location");
    let is_trigger = D(message.get("text")).str().is_some_and(|text| text.starts_with("[Geofence trigger:"));
    if !has_tz && !has_location && !is_trigger {
        return Value::Object(message);
    }
    message.shift_remove("tz");
    message.shift_remove("location");
    if is_trigger {
        message.insert("text".into(), "[Private owner routine trigger]".into());
    }
    Value::Object(message)
}

/// A run without the cards a member may not see: widget cards and a plan only the host reads.
pub fn without_widget_cards(run: &Value) -> Value {
    let mut run = run.clone();
    if D::of(&run).g("a2uiSurfaces").list().iter().any(|surface| D::of(surface).g("hostPlan").truthy())
        && let Some(fields) = run.as_object_mut()
    {
        let kept: Vec<Value> = D(fields.get("a2uiSurfaces")).list().iter().filter(|surface| !D::of(surface).g("hostPlan").truthy()).cloned().collect();
        fields.insert("a2uiSurfaces".into(), Value::Array(kept));
    }
    if !D::of(&run).g("cards").list().iter().any(|card| D::of(card).g("widget").truthy()) {
        return run;
    }
    if let Some(fields) = run.as_object_mut() {
        let kept: Vec<Value> = D(fields.get("cards")).list().iter().filter(|card| !D::of(card).g("widget").truthy()).cloned().collect();
        fields.insert("cards".into(), Value::Array(kept));
    }
    run
}

/// Whether a role may see a task: its project, tasks, and every bot on it.
pub fn task_allowed(role: Option<&Value>, task: Option<&Value>) -> bool {
    let task = D(task);
    let role = D(role);
    if !task.truthy() || !project_allowed(role.0, task.g("projectId").0) || !allows(role.g("perms"), "tasks", "view") {
        return false;
    }
    let mut ids: Vec<D> = vec![task.g("botId"), task.g("reviewerBotId"), task.g("orchestratorBotId")];
    let actors = [task.g("assignee"), task.g("orchestrator")];
    ids.extend(actors.iter().copied().filter(|actor| actor.g("kind").is_str("bot")).map(|actor| actor.g("id")));
    ids.extend(task.g("reviewers").list().iter().map(D::of).filter(|actor| actor.g("kind").is_str("bot")).map(|actor| actor.g("id")));
    ids.into_iter().all(|id| !id.truthy() || (allows(role.g("perms"), "agents", "view") && visible_d(role, id)))
}

/// Whether a member's role may decide a task's review: it waits for a person, with no bot to do it.
pub fn reviewable(role: Option<&Value>, task: Option<&Value>) -> bool {
    let task = D(task);
    allows(D(role).g("perms"), "tasks", "review")
        && task.g("status").is_str("review")
        && !task.g("gate").truthy()
        && !task.g("reviewerBotId").truthy()
        && !task.g("reviewers").list().iter().any(|reviewer| {
            let reviewer = D::of(reviewer);
            !task.g("teamProposal").truthy() || !reviewer.g("kind").is_str("person") || !reviewer.g("id").is_str("owner")
        })
}

/// The files a role may read: a wiki page is shared with it, or it is not.
pub fn member_page(role: &Value, value: Option<&Value>) -> Result<Value> {
    let page = D(value);
    if !page.truthy() || !page_allowed(Some(role), page.g("path").str()) {
        return Err(Error::new("This wiki page is not shared with your role."));
    }
    let mut page = spread_without(page, &["record"]);
    if D::of(role).g("pages").arr().is_some() {
        for key in ["links", "backlinks"] {
            let kept: Vec<Value> = D(page.get(key)).list().iter().filter(|path| page_allowed(Some(role), path.as_str())).cloned().collect();
            page.insert(key.to_owned(), Value::Array(kept));
        }
        page.insert("missing".into(), Value::Array(Vec::new()));
    }
    Ok(Value::Object(page))
}

/// The wiki as a role is sent it: the pages shared with it, their folders, and its guide.
pub fn member_tree(role: &Value, tree: &Value) -> Result<Value> {
    if !allows(D::of(role).g("perms"), "wiki", "view") {
        return Err(Error::new("The wiki is not shared with your role."));
    }
    let tree = D::of(tree);
    let mut pages = Vec::new();
    for page in tree.g("pages").list() {
        if page_allowed(Some(role), D::of(page).g("path").str()) {
            pages.push(member_page(role, Some(page))?);
        }
    }
    let limited = D::of(role).g("pages").arr().is_some();
    let folders: Vec<Value> = tree
        .g("folders")
        .list()
        .iter()
        .filter(|folder| {
            !limited
                || folder
                    .as_str()
                    .is_some_and(|folder| pages.iter().any(|page| D::of(page).g("path").str().is_some_and(|path| path.starts_with(&format!("{folder}/")))))
        })
        .cloned()
        .collect();
    let mut out = Map::new();
    out.insert("pages".into(), Value::Array(pages));
    out.insert("folders".into(), Value::Array(folders));
    if !page_allowed(Some(role), tree.g("guide").str()) {
        out.insert("guide".into(), "".into());
    } else {
        put_defined(&mut out, "guide", tree.g("guide"));
    }
    if let Some(revision) = tree.g("revision").0 {
        out.insert("revision".into(), revision.clone());
    }
    out.insert("suggested".into(), bk_base::json!({ "projects": [] }));
    Ok(Value::Object(out))
}

/// Whether a role sees a workflow: the workflow is shared with it, and so is every bot and chat it names.
pub fn workflow_visible(role: &Value, workflow: Option<&Value>, can_read_chat: &dyn Fn(&Value) -> bool) -> bool {
    let role_d = D::of(role);
    let workflow = D(workflow);
    if !allows(role_d.g("perms"), "workflows", "view") || !workflow.truthy() || workflow.0.is_some_and(is_geofence_workflow) {
        return false;
    }
    if let Some(shared) = role_d.g("workflows").arr()
        && !workflow.g("id").0.is_some_and(|id| shared.contains(id))
    {
        return false;
    }
    workflow.g("nodes").list().iter().all(|node| {
        let node = D::of(node);
        let config = node.g("config");
        let (bot_id, bot_name, chat_id, routine_chat_id) = (config.g("botId"), config.g("botName"), config.g("chatId"), config.g("routineChatId"));
        if (node.g("kind").is_str("agent") || bot_id.truthy() || bot_name.truthy())
            && (!allows(role_d.g("perms"), "agents", "view") || !visible_d(role_d, bot_id))
        {
            return false;
        }
        (!chat_id.truthy() || chat_id.0.is_some_and(can_read_chat)) && (!routine_chat_id.truthy() || routine_chat_id.0.is_some_and(can_read_chat))
    })
}

/// The workflows and runs a role sees.
pub fn member_workflows(role: &Value, workflows: &[Value], runs: &[Value], can_read_chat: &dyn Fn(&Value) -> bool) -> (Vec<Value>, Vec<Value>) {
    let list: Vec<Value> = workflows.iter().filter(|item| workflow_visible(role, Some(item), can_read_chat)).cloned().collect();
    let ids: Vec<Option<&Value>> = list.iter().map(|item| D::of(item).g("id").0).collect();
    let runs = runs.iter().filter(|run| !D::of(run).g("triggerKind").is_str("geofence") && ids.contains(&D::of(run).g("workflowId").0)).cloned().collect();
    (list, runs)
}
