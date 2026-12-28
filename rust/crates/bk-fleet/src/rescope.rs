//! What comes back from another computer, given scoped ids again so the window keeps working with
//! one set of ids, and the helpers that read a scoped id out of an argument. It follows
//! `unscopeValueForHost`, `findHostInValue`, `rescopeResult` and `combineMergedDesktopSpaceContent`
//! of `desktop/desktop/unified-hosts.mjs`.

use std::collections::HashSet;

use bk_base::json::{self, Json, Map, Value};
use bk_methods::methods::CHANNEL_WORK_METHODS;

use crate::ids::{LOCAL_HOST_ID, parse_scoped_id, scope_id};
use crate::js::{Scope, by_difference, each_object, has_text, number_of, scope_fields, scope_list, scoped, sort_by_js};
use crate::scope::{scope_action_card, scope_channel, scope_channel_answer, scope_chat_message, scope_pipeline_id, scope_workflow, scope_workflow_run};
use crate::tables::RETURNS_SCOPED_ID;

/// Recursively replaces any scoped id belonging to `host_id` with its raw id, leaving other text alone.
pub fn unscope_value_for_host(value: &Value, host_id: &str) -> Value {
    match value {
        Value::String(text) => match parse_scoped_id(text) {
            Some(parsed) if parsed.host_id == host_id => Value::String(parsed.raw_id),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(|item| unscope_value_for_host(item, host_id)).collect()),
        Value::Object(object) => Value::Object(object.iter().map(|(key, held)| (key.clone(), unscope_value_for_host(held, host_id))).collect()),
        other => other.clone(),
    }
}

const NAMED_KEYS: [&str; 19] = [
    "chatId",
    "botId",
    "id",
    "requestId",
    "spaceId",
    "projectId",
    "sectionId",
    "taskId",
    "parentId",
    "goalId",
    "parentGoalId",
    "orchestratorBotId",
    "reviewerBotId",
    "routineId",
    "botIds",
    "workflowId",
    "runId",
    "connectionId",
    "routineChatId",
];

/// The first other computer an argument names (shallow or nested plain objects and lists).
pub fn find_host_in_value(value: &Value) -> Option<String> {
    find_host(value, 0)
}

fn find_host(value: &Value, depth: usize) -> Option<String> {
    if depth > 5 {
        return None;
    }
    match value {
        Value::Null => None,
        Value::String(text) => parse_scoped_id(text).map(|parsed| parsed.host_id),
        Value::Array(items) => items.iter().find_map(|item| find_host(item, depth + 1)),
        Value::Object(object) => {
            if let Some(host) = object.text("hostId").filter(|host| !host.is_empty() && *host != LOCAL_HOST_ID) {
                return Some(host.to_owned());
            }
            NAMED_KEYS.iter().chain(["nodes"].iter()).filter(|key| object.contains_key(**key)).find_map(|key| find_host(object.at(key), depth + 1))
        }
        _ => None,
    }
}

fn with_host(object: &mut Map, host_id: &str) {
    object.insert("hostId".into(), host_id.into());
}

fn meta_of(host_id: &str) -> Map {
    let mut meta = Map::new();
    with_host(&mut meta, host_id);
    meta
}

fn scope_note(note: &Value, s: Scope) -> Value {
    let Value::Object(source) = note else { return note.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["botId"], s);
    if has_text(source.at("task").at("id"))
        && let Some(Value::Object(task)) = out.get_mut("task")
    {
        scope_fields(task, &["id"], s);
    }
    Value::Object(out)
}

fn scope_artifact(item: &Value, s: Scope) -> Value {
    let Value::Object(source) = item else { return item.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["id", "botId", "chatId"], s);
    Value::Object(out)
}

fn fields(result: &Value, keys: &[&str], s: Scope) -> Value {
    let mut out = result.clone();
    if let Value::Object(object) = &mut out {
        scope_fields(object, keys, s);
    }
    out
}

fn map_objects(result: &Value, key: &str, change: impl Fn(&Value) -> Value) -> Value {
    let mut out = result.clone();
    if let Value::Object(object) = &mut out
        && let Some(Value::Array(items)) = object.get_mut(key)
    {
        for item in items {
            *item = change(item);
        }
    }
    out
}

fn scope_goal(goal: &mut Value, s: Scope) {
    if let Value::Object(object) = goal {
        scope_fields(object, &["id", "botId", "spaceId", "parentGoalId"], s);
    }
}

fn scope_lead(lead: &mut Value, s: Scope) {
    if let Value::Object(object) = lead {
        scope_fields(object, &["botId", "convertedGoalId"], s);
    }
}

/// Re-scopes what a call to another computer answered, so the window keeps working with unified ids.
pub fn rescope_result(name: &str, host_id: &str, result: &Value) -> Value {
    if host_id.is_empty() || host_id == LOCAL_HOST_ID || result.is_null() {
        return result.clone();
    }
    let s_fn = |id: &str| scope_id(host_id, id);
    let s: Scope = &s_fn;
    // `typeof result === "object"` is true for a list too, and `{...list}` is an object keyed by place.
    let is_object = result.is_object() || result.is_array();
    let orig = result;
    let indexed;
    let result = if let Value::Array(items) = orig {
        indexed = Value::Object(items.iter().enumerate().map(|(index, item)| (index.to_string(), item.clone())).collect());
        &indexed
    } else {
        result
    };
    let meta = meta_of(host_id);

    if name == "childWorkDetail"
        && result.yes("delegated")
        && let Some(mut child) = result.as_object().cloned()
    {
        crate::scope::scope_child(&mut child, s);
        return Value::Object(child);
    }

    if name == "market.recipeDraftPreview" && result.at("existingPreferences").at("botIds").is_array() {
        let mut out = result.clone();
        if let Some(Value::Object(preferences)) = out.as_object_mut().and_then(|object| object.get_mut("existingPreferences")) {
            scope_list(preferences, "botIds", s);
        }
        return out;
    }
    if RETURNS_SCOPED_ID.contains(&name) {
        if result.is_string() {
            return scoped(result, s);
        }
        if is_object {
            return fields(result, &["id", "chatId", "botId", "spaceId", "projectId"], s);
        }
    }
    if name == "saveTask" && is_object {
        return fields(result, &["id", "botId", "chatId", "projectId"], s);
    }
    if name == "interjectTask" && is_object && has_text(result.at("id")) {
        return fields(result, &["id"], s);
    }
    if name == "projectNotebook" && is_object && result.at("notes").is_array() {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            for key in ["notes", "related"] {
                if let Some(Value::Array(items)) = object.get_mut(key) {
                    for item in items {
                        *item = scope_note(item, s);
                    }
                }
            }
        }
        return out;
    }
    if CHANNEL_WORK_METHODS.contains(&name) {
        return scope_channel_answer(name, orig, s);
    }
    if name == "saveProjectNote" || name == "resolveProjectNote" {
        return scope_note(result, s);
    }
    if name == "forkChat" && result.is_string() {
        return scoped(result, s);
    }
    if matches!(name, "artifacts.list" | "artifacts.resolve" | "projectArtifacts") && is_object && result.at("items").is_array() {
        return map_objects(result, "items", |item| scope_artifact(item, s));
    }
    if name == "artifacts.read" && is_object && json::truthy(result.at("artifact")) {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            let artifact = scope_artifact(object.at("artifact"), s);
            object.insert("artifact".into(), artifact);
        }
        return out;
    }
    if matches!(name, "addProjectArtifact" | "removeProjectArtifact")
        && let Value::Array(items) = orig
    {
        return Value::Array(items.iter().map(|item| scoped(item, s)).collect());
    }
    if name == "chat.cardAction" && is_object {
        let mut out = fields(result, &["chatId", "botId"], s);
        if json::truthy(result.at("card"))
            && let Value::Object(object) = &mut out
        {
            object.insert("card".into(), scope_action_card(result.at("card"), s));
        }
        return out;
    }
    if name == "channelsList"
        && let Value::Array(items) = orig
    {
        return Value::Array(items.iter().map(|connection| scope_channel(connection, s, Some(&meta))).collect());
    }
    if matches!(name, "channelAdd" | "channelUpdate" | "channelBind" | "channelSetPolicy" | "channelPause" | "channelResume") && is_object {
        return scope_channel(result, s, Some(&meta));
    }
    if name == "channelRemove" && is_object {
        return fields(result, &["id"], s);
    }
    if matches!(name, "channelPairList" | "channelNotifyDestinations")
        && let Value::Array(items) = orig
    {
        return Value::Array(
            items
                .iter()
                .map(|item| match item {
                    Value::Object(object) => {
                        let mut out = object.clone();
                        scope_fields(&mut out, &["connectionId"], s);
                        with_host(&mut out, host_id);
                        Value::Object(out)
                    }
                    other => other.clone(),
                })
                .collect(),
        );
    }
    if matches!(name, "channelPairApprove" | "channelPairDeny") && is_object {
        return fields(result, &["connectionId"], s);
    }
    if name == "channelLogs"
        && let Value::Array(items) = orig
    {
        return Value::Array(
            items
                .iter()
                .map(|item| match item {
                    Value::Object(object) => {
                        let mut out = object.clone();
                        scope_fields(&mut out, &["connectionId", "turnId"], s);
                        with_host(&mut out, host_id);
                        Value::Object(out)
                    }
                    other => other.clone(),
                })
                .collect(),
        );
    }
    if name == "workflowsList" && is_object {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            if let Some(Value::Array(items)) = object.get_mut("workflows") {
                for item in items {
                    *item = scope_workflow(item, s, Some(&meta));
                }
            }
            if let Some(Value::Array(items)) = object.get_mut("runs") {
                for item in items {
                    *item = scope_workflow_run(item, s, Some(&meta));
                }
            }
        }
        return out;
    }
    if matches!(name, "workflowCreate" | "workflowUpdate" | "workflowPause" | "workflowResume") && is_object {
        return scope_workflow(result, s, Some(&meta));
    }
    if matches!(name, "workflowRun" | "workflowRetryRun" | "workflowRespondApproval" | "workflowCancelRun") && is_object {
        return scope_workflow_run(result, s, Some(&meta));
    }
    if name == "workflowImportText" && is_object && json::truthy(result.at("workflow")) {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            let workflow = scope_workflow(result.at("workflow"), s, Some(&meta));
            object.insert("workflow".into(), workflow);
        }
        return out;
    }
    if name == "startProjectThread" && is_object && has_text(result.at("chatId")) {
        return fields(result, &["chatId"], s);
    }
    if matches!(name, "setTaskPipeline" | "moveTaskStage" | "taskStageGate") && has_text(result) {
        return scoped(result, s);
    }
    if name == "setProjectPipeline"
        && let Some(id) = result.as_str().filter(|id| !id.is_empty())
    {
        return Value::String(scope_pipeline_id(id, s));
    }
    let scope_pipeline = |pipeline: &Value| -> Value {
        let Value::Object(object) = pipeline else { return pipeline.clone() };
        if !has_text(object.at("id")) {
            return pipeline.clone();
        }
        let mut out = object.clone();
        if let Some(id) = object.text("id") {
            out.insert("id".into(), scope_pipeline_id(id, s).into());
        }
        scope_fields(&mut out, &["projectId"], s);
        Value::Object(out)
    };
    if name == "taskPipelines"
        && let Value::Array(items) = orig
    {
        return Value::Array(items.iter().map(scope_pipeline).collect());
    }
    if name == "saveTaskPipeline" && is_object && has_text(result.at("id")) {
        return scope_pipeline(result);
    }
    if name == "setProjectCoordinator" && is_object && has_text(result.at("botId")) {
        return fields(result, &["botId"], s);
    }
    // Test routing ("decision-routing-v1"): the chosen bot and each option name bots of that computer.
    if name == "testProjectRouting" && is_object && has_text(result.at("botId")) {
        let mut out = fields(result, &["botId"], s);
        if let Value::Object(object) = &mut out
            && let Some(Value::Array(options)) = object.get_mut("options")
        {
            for option in options {
                if has_text(option.at("botId")) {
                    *option = fields(option, &["botId"], s);
                }
            }
        }
        return out;
    }
    if name == "projectThreadStatus" && is_object {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            if json::truthy(result.at("project"))
                && let Some(Value::Object(project)) = object.get_mut("project")
            {
                scope_fields(project, &["id"], s);
            }
            if json::truthy(result.at("coordinator"))
                && let Some(Value::Object(coordinator)) = object.get_mut("coordinator")
            {
                scope_fields(coordinator, &["botId"], s);
            }
            let mut threads = if result.at("threads").is_null() { Vec::new() } else { result.list("threads").to_vec() };
            for thread in &mut threads {
                *thread = fields(thread, &["chatId", "botId", "taskId", "epicId"], s);
            }
            object.insert("threads".into(), Value::Array(threads));
            let mut tasks = if result.at("tasks").is_null() { Vec::new() } else { result.list("tasks").to_vec() };
            for task in &mut tasks {
                *task = fields(task, &["id", "chatId", "parentId"], s);
            }
            object.insert("tasks".into(), Value::Array(tasks));
        }
        return out;
    }
    if name == "startProjectJob"
        && let Value::Array(items) = orig
    {
        return Value::Array(items.iter().map(|item| if item.is_string() { scoped(item, s) } else { item.clone() }).collect());
    }
    if matches!(name, "claudeArtifacts.status" | "claudeArtifacts.setModel" | "claudeArtifacts.setBotApproval" | "claudeArtifacts.revokeBotApproval")
        && is_object
    {
        return map_objects(result, "grants", |grant| if has_text(grant.at("botId")) { fields(grant, &["botId"], s) } else { grant.clone() });
    }
    if name == "proactiveAct" && is_object && has_text(result.at("chatId")) {
        return fields(result, &["chatId"], s);
    }
    if matches!(name, "link.messages" | "artifactMessagePage") && is_object {
        let mut out = fields(result, &["chatId"], s);
        if let Value::Object(object) = &mut out {
            if let Some(Value::Array(messages)) = object.get_mut("messages") {
                for message in messages {
                    *message = scope_chat_message(message, s);
                }
            }
            if let Some(Value::Array(runs)) = object.get_mut("runs") {
                for run in runs {
                    // `{...run}` of nothing is an empty object.
                    let mut kept = run.as_object().cloned().unwrap_or_default();
                    scope_fields(&mut kept, &["id", "chatId", "botId"], s);
                    *run = Value::Object(kept);
                }
            }
        }
        return out;
    }
    if name == "spaces.movePanel" && has_text(result.at("id")) {
        return fields(result, &["id"], s);
    }
    if name == "spaces.read" && is_object {
        let mut out = fields(result, &["id", "projectId"], s);
        if let Value::Object(object) = &mut out {
            if let Some(seen) = result.at("seenItems").as_object() {
                let keyed: Map = seen.iter().map(|(key, held)| (s(key), held.clone())).collect();
                object.insert("seenItems".into(), Value::Object(keyed));
            }
            if let Some(Value::Array(panels)) = object.get_mut("panels") {
                for panel in panels {
                    let mut kept = panel.as_object().cloned().unwrap_or_default();
                    scope_fields(&mut kept, &["id", "botId", "chatId", "projectId", "refreshChatId", "spaceId"], s);
                    with_host(&mut kept, host_id);
                    *panel = Value::Object(kept);
                }
            }
            if let Some(Value::Array(cards)) = object.get_mut("cards") {
                for card in cards {
                    let mut kept = card.as_object().cloned().unwrap_or_default();
                    scope_fields(&mut kept, &["id", "botId", "spaceId", "parentGoalId"], s);
                    scope_list(&mut kept, "linkedRoutineIds", s);
                    with_host(&mut kept, host_id);
                    *card = Value::Object(kept);
                }
            }
        }
        return out;
    }
    if name == "goalLeads"
        && let Value::Array(items) = orig
    {
        return Value::Array(items.iter().map(|lead| fields(lead, &["botId", "convertedGoalId"], s)).collect());
    }
    if matches!(name, "goalCreate" | "goalLeadRespond") && is_object {
        let mut out = fields(result, &["id", "goalId", "botId", "spaceId", "parentGoalId"], s);
        if let Value::Object(object) = &mut out {
            if let Some(lead) = object.get_mut("lead").filter(|lead| lead.is_object()) {
                scope_lead(lead, s);
            }
            if let Some(goal) = object.get_mut("goal").filter(|goal| goal.is_object()) {
                scope_goal(goal, s);
            }
        }
        return out;
    }
    if name == "goalRead" && is_object {
        let mut out = fields(result, &["goalId"], s);
        if let Value::Object(object) = &mut out {
            if let Some(goal) = object.get_mut("goal").filter(|goal| goal.is_object()) {
                scope_goal(goal, s);
            }
            if let Some(Value::Array(subgoals)) = object.get_mut("subgoals") {
                for sub in subgoals {
                    if !sub.is_object() {
                        *sub = Value::Object(Map::new());
                    }
                    scope_goal(sub, s);
                }
            }
        }
        return out;
    }
    if matches!(name, "goalProgressAdd" | "goalDocSave" | "goalNoteSave" | "goalLetterRead") && is_object {
        return fields(result, &["goalId"], s);
    }
    if name == "routine" && is_object {
        return fields(result, &["id", "botId", "chatId"], s);
    }
    if name == "mentionables" && orig.is_object() {
        let mut out = result.clone();
        if let Value::Object(object) = &mut out {
            each_has_id(object, "projects", &["id"], s);
            each_has_id(object, "tasks", &["id", "projectId"], s);
            each_has_id(object, "bots", &["id"], s);
        }
        return out;
    }
    if name == "mentionables"
        && let Value::Array(items) = orig
    {
        return Value::Array(
            items
                .iter()
                .map(|item| if has_text(item.at("id")) && item.text("kind") == Some("bot") { fields(item, &["id"], s) } else { item.clone() })
                .collect(),
        );
    }
    orig.clone()
}

/// Items that are objects with a text `id` get the fields scoped; the others stay.
fn each_has_id(object: &mut Map, key: &str, keys: &[&str], s: Scope) {
    each_object(object, key, |item| {
        if has_text(item.at("id")) {
            scope_fields(item, keys, s);
        }
    });
}

/// One computer's answer to a `spaces.read` of a merged built-in space.
#[derive(Clone, Debug)]
pub struct SpaceRead {
    /// The computer asked.
    pub host_id: String,
    /// Its name.
    pub host_name: String,
    /// Whether the read failed (an offline computer's too).
    pub failed: bool,
    /// What it answered.
    pub content: Option<Value>,
}

/// Combines the `spaces.read` answers of several computers for a merged built-in space.
///
/// Panels of every computer are kept in order and tagged with `hostId` and `hostName`. Cards are
/// interleaved newest first (`createdAt`, then `updatedAt`). A computer that failed is left out
/// quietly and counted in `offlineCount`.
pub fn combine_merged_desktop_space_content(merged_id: &str, rev: &Value, responses: &[SpaceRead], base_offline_count: usize) -> Value {
    let mut panels: Vec<Value> = Vec::new();
    let mut cards: Vec<Value> = Vec::new();
    let mut seen_items = Map::new();
    let mut has_seen_items = false;
    let mut seen_at = 0.0_f64;
    let mut failed_reads = 0usize;
    let mut contributing: HashSet<&str> = HashSet::new();

    let tagged = |item: &Value, response: &SpaceRead| -> Value {
        let Value::Object(object) = item else { return item.clone() };
        let mut out = object.clone();
        if out.at("hostId").is_null() {
            out.insert("hostId".into(), response.host_id.clone().into());
        }
        if out.at("hostName").is_null() {
            out.insert("hostName".into(), response.host_name.clone().into());
        }
        Value::Object(out)
    };

    for response in responses {
        let content = match &response.content {
            Some(content) if !response.failed && json::truthy(content) => content,
            _ => {
                failed_reads += 1;
                continue;
            }
        };
        let at = if content.at("seenAt").is_null() { 0.0 } else { bk_base::js::to_number(content.at("seenAt")) };
        if at > seen_at {
            seen_at = at;
        }
        if let Value::Object(seen) = content.at("seenItems") {
            has_seen_items = true;
            for (item_id, at) in seen {
                let before = seen_items.get(item_id).map_or(0.0, bk_base::js::to_number);
                let at = bk_base::js::to_number(at);
                let most = if before.is_nan() || at.is_nan() { f64::NAN } else { before.max(at) };
                seen_items.insert(item_id.clone(), json::number(most));
            }
        }
        let host_panels: Vec<Value> = content.list("panels").iter().map(|panel| tagged(panel, response)).collect();
        let host_cards: Vec<Value> = content.list("cards").iter().map(|card| tagged(card, response)).collect();
        if !host_panels.is_empty() || !host_cards.is_empty() {
            contributing.insert(&response.host_id);
        }
        panels.extend(host_panels);
        cards.extend(host_cards);
    }

    sort_by_js(&mut cards, |a, b| {
        let by_created = number_of(b, &["createdAt"]) - number_of(a, &["createdAt"]);
        if by_created != 0.0 && !by_created.is_nan() {
            by_difference(by_created)
        } else {
            by_difference(number_of(b, &["updatedAt"]) - number_of(a, &["updatedAt"]))
        }
    });

    let mut out = Map::new();
    out.insert("id".into(), merged_id.into());
    out.insert("rev".into(), rev.clone());
    out.insert("seenAt".into(), json::number(seen_at));
    if has_seen_items {
        out.insert("seenItems".into(), Value::Object(seen_items));
    }
    out.insert("panels".into(), Value::Array(panels));
    out.insert("cards".into(), Value::Array(cards));
    out.insert("offlineCount".into(), (base_offline_count + failed_reads).into());
    out.insert("contributingHosts".into(), contributing.len().into());
    Value::Object(out)
}
