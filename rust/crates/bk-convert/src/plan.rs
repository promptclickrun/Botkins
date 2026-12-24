//! What a conversion will do, bot by bot, before it does anything: the targets that can take a bot,
//! the plan built from a person's choices, and the short form of a job. Follows
//! `listConversionTargets`, `buildConversionPlan` and `summarizeJob` in `node-convert.mjs`.

use std::{collections::HashMap, path::Path};

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, json::number, json::truthy};

use crate::text::{CONTINUITY_CAPABILITY, DELETE_CONFIRM_PHRASE, MIGRATION_RECEIPT_VERSION, SNAPSHOTS_DIR, VALID_ACTIONS, safe_text};

/// Whether a host said it takes continuity data and goals.
pub fn target_supports_continuity(host: &Value) -> bool {
    host.at("capabilities").as_array().is_some_and(|caps| caps.iter().any(|cap| cap.as_str() == Some(CONTINUITY_CAPABILITY)))
}

/// The same-owner hosts a bot may move to, from what teamwork knows of each.
pub fn conversion_targets(hosts: &[Value]) -> Vec<Value> {
    hosts
        .iter()
        .map(|host| {
            json!({
                "serverId": host.at("serverId").clone(),
                "name": host.at("name").clone(),
                "role": if truthy(host.at("role")) { host.at("role").clone() } else { json!("standard") },
                "online": !host.no("online") && !truthy(host.at("unavailable")),
                "unavailable": truthy(host.at("unavailable")),
                "paused": truthy(host.at("paused")),
                "migrationReceiptVersion": js::integer(host.at("migrationReceiptVersion")).unwrap_or(1),
                "capabilities": if host.at("capabilities").is_array() { host.at("capabilities").clone() } else { json!([]) },
                "botCount": host.at("bots").as_array().map_or(0, Vec::len),
            })
        })
        .collect()
}

/// A conversion job as the apps see it; nothing for no job.
pub fn summarize_job(job: &Value) -> Value {
    if !truthy(job) {
        return Value::Null;
    }
    let or_null = |value: &Value| if value.is_null() { Value::Null } else { value.clone() };
    let items: Vec<Value> = job
        .list("items")
        .iter()
        .map(|item| {
            json!({
                "botId": item.at("botId").clone(),
                "botName": item.at("botName").clone(),
                "action": item.at("action").clone(),
                "targetHostId": or_null(item.at("targetHostId")),
                "targetHostName": or_null(item.at("targetHostName")),
                "transferId": or_null(item.at("transferId")),
                "targetBotId": or_null(item.at("targetBotId")),
                "stage": item.at("stage").clone(),
                "error": or_null(item.at("error")),
                "verification": or_null(item.at("verification")),
            })
        })
        .collect();
    let mut out = Map::new();
    for key in ["id", "status", "nodeName"] {
        if job.has(key) {
            out.put(key, job.at(key).clone());
        }
    }
    out.put("sharedProjects", Value::Array(job.list("sharedProjects").to_vec()));
    out.put("snapshotId", or_null(job.at("snapshotId")));
    out.put("snapshotPath", or_null(job.at("snapshotPath")));
    for key in ["createdAt", "updatedAt"] {
        if job.has(key) {
            out.put(key, job.at(key).clone());
        }
    }
    out.put("error", or_null(job.at("error")));
    out.put("items", Value::Array(items));
    Value::Object(out)
}

fn plural(count: usize) -> &'static str {
    if count == 1 { "" } else { "s" }
}

fn total(items: &[&Value], key: &str) -> Value {
    number(items.iter().map(|item| js::to_number(item.at(key))).sum())
}

/// Builds and checks the plan for every bot on this computer: a choice for each (move, keep or
/// delete), an online host for each move, and the typed `DELETE` when anything is deleted.
/// `inventory` is what the workspace reports of itself (`inspectLocalWorkspace`), `host_name` the
/// name this computer has as a node host and `dir` its data folder.
pub fn build_conversion_plan(inventory: &Value, host_name: &str, dir: &Path, input: &Value, online_hosts: &[Value]) -> Result<Value> {
    let name_source = if truthy(input.at("nodeName")) { input.at("nodeName").clone() } else { json!(host_name) };
    let node_name = safe_text(&name_source, 80);
    if node_name.is_empty() {
        return Err(Error::new("Give this node host a name."));
    }
    let bots = inventory.list("bots");
    let host_map: HashMap<&str, &Value> = online_hosts.iter().filter_map(|host| host.text("serverId").map(|id| (id, host))).collect();
    let mut raw: HashMap<String, Value> = HashMap::new();

    let same_for_all = input.at("sameForAll");
    if matches!(same_for_all, Value::Object(_) | Value::Array(_)) && truthy(same_for_all) {
        let action = same_for_all.at("action");
        if !action.as_str().is_some_and(|action| VALID_ACTIONS.contains(&action)) {
            return Err(Error::new("Choose move, keep, or delete for same-for-all."));
        }
        for bot in bots {
            let mut choice = Map::new();
            choice.put("botId", bot.at("id").clone());
            choice.put("action", action.clone());
            if truthy(same_for_all.at("targetHostId")) {
                choice.put("targetHostId", same_for_all.at("targetHostId").clone());
            }
            if let Some(id) = bot.text("id") {
                raw.insert(id.to_owned(), Value::Object(choice));
            }
        }
    }

    let supplied: Vec<Value> = match input.at("botActions") {
        Value::Array(items) => items.clone(),
        Value::Object(fields) => fields
            .iter()
            .map(|(bot_id, entry)| {
                let mut item = Map::new();
                item.put("botId", bot_id.as_str());
                match entry {
                    Value::String(action) => item.put("action", action.as_str()),
                    Value::Object(more) => item.extend(more.clone()),
                    _ => {}
                }
                Value::Object(item)
            })
            .collect(),
        _ => Vec::new(),
    };
    for item in supplied {
        if let Some(id) = item.text("botId") {
            raw.insert(id.to_owned(), item.clone());
        }
    }

    let mut bot_plans: Vec<Value> = Vec::new();
    let mut errors: Vec<String> = Vec::new();
    for bot in bots {
        let name = js::string(bot.at("name"));
        let choice = bot.text("id").and_then(|id| raw.get(id));
        let Some(choice) = choice.filter(|choice| choice.at("action").as_str().is_some_and(|action| VALID_ACTIONS.contains(&action))) else {
            errors.push(format!("Choose Move, Keep locally, or Delete for {name}."));
            continue;
        };
        let action = choice.text("action").unwrap_or("");
        let mut target_id = Value::Null;
        let mut target_name = Value::Null;
        let mut target_has_continuity = false;
        if action == "move" {
            let wanted = choice.text("targetHostId").map_or("", js::trim);
            if wanted.is_empty() {
                errors.push(format!("Choose a destination host to move {name}."));
                continue;
            }
            let Some(host) = host_map.get(wanted) else {
                errors.push(format!("Destination host for {name} was not found among your same-owner hosts."));
                continue;
            };
            let host_label = js::string(host.at("name"));
            if !truthy(host.at("online")) || truthy(host.at("unavailable")) {
                errors.push(format!("Destination host {host_label} is offline. Bring it online or pick another choice for {name}."));
                continue;
            }
            let receipt_version = js::integer(host.at("migrationReceiptVersion")).unwrap_or(1);
            if truthy(bot.at("requiresExtendedReceipt")) && receipt_version < MIGRATION_RECEIPT_VERSION {
                errors.push(format!(
                    "Update Botkins on {host_label} before moving {name}: it has proactive traces or alert cards that older host versions cannot transfer or verify."
                ));
                continue;
            }
            target_has_continuity = target_supports_continuity(host);
            if !target_has_continuity && truthy(bot.at("hasContinuityData")) {
                errors.push(format!("Update {host_label} to move this bot."));
                continue;
            }
            target_id = json!(wanted);
            target_name = host.at("name").clone();
        }
        bot_plans.push(json!({
            "botId": bot.at("id").clone(),
            "botName": bot.at("name").clone(),
            "role": bot.at("role").clone(),
            "action": action,
            "targetHostId": target_id,
            "targetHostName": target_name,
            "targetSupportsContinuity": target_has_continuity,
            "chatCount": bot.at("chatCount").clone(),
            "messageCount": bot.at("messageCount").clone(),
            "routineCount": bot.at("routineCount").clone(),
            "activeRoutineCount": bot.at("activeRoutineCount").clone(),
            "panelCount": bot.at("panelCount").clone(),
            "traceCount": bot.at("traceCount").clone(),
            "proactiveCardRefCount": bot.at("proactiveCardRefCount").clone(),
            "requiresExtendedReceipt": bot.at("requiresExtendedReceipt").clone(),
            "goalCount": if bot.at("goalCount").is_null() { json!(0) } else { bot.at("goalCount").clone() },
            "memoryBytes": bot.at("memoryBytes").clone(),
            "profileFileCount": bot.list("profileFiles").len(),
            "skillCount": bot.at("skillCount").clone(),
            "pluginCount": bot.list("plugins").len(),
            "projectRefCount": bot.list("projectRefs").len(),
        }));
    }

    let projects = inventory.at("shared").at("projects").list("items");
    let with_folder: Vec<&str> = projects.iter().filter(|project| truthy(project.at("hasFolder"))).filter_map(|project| project.text("id")).collect();
    let shared_projects: Vec<Value> = match input.at("sharedProjects") {
        Value::Array(ids) => {
            let mut seen: Vec<&Value> = Vec::new();
            for id in ids.iter().filter(|id| id.as_str().is_some_and(|id| with_folder.contains(&id))) {
                if !seen.contains(&id) {
                    seen.push(id);
                }
            }
            seen.into_iter().cloned().collect()
        }
        _ => projects.iter().filter(|project| truthy(project.at("shared"))).map(|project| project.at("id").clone()).collect(),
    };

    let of = |action: &str| -> Vec<&Value> { bot_plans.iter().filter(|item| item.text("action") == Some(action)).collect() };
    let (moving, keeping, deleting) = (of("move"), of("keep"), of("delete"));
    let vault_count = js::to_number(inventory.at("shared").at("vault").at("count"));
    let routines_moving = total(&moving, "routineCount");
    let counts = json!({
        "totalBots": bots.len(),
        "moveBots": moving.len(),
        "keepBots": keeping.len(),
        "deleteBots": deleting.len(),
        "chatsMoving": total(&moving, "chatCount"),
        "chatsKeeping": total(&keeping, "chatCount"),
        "chatsDeleting": total(&deleting, "chatCount"),
        "messagesMoving": total(&moving, "messageCount"),
        "routinesMoving": routines_moving.clone(),
        "routinesKeeping": total(&keeping, "routineCount"),
        "routinesDeleting": total(&deleting, "routineCount"),
        "panelsMoving": total(&moving, "panelCount"),
        "panelsDeleting": total(&deleting, "panelCount"),
        "memoryBotsMoving": moving.iter().filter(|item| js::to_number(item.at("memoryBytes")) > 0.0).count(),
        "profileFilesMoving": total(&moving, "profileFileCount"),
        "skillsMoving": total(&moving, "skillCount"),
        "pluginEnablementsMoving": total(&moving, "pluginCount"),
        "projectRefsMoving": total(&moving, "projectRefCount"),
        "vaultEntriesLeftBehind": inventory.at("shared").at("vault").at("count").clone(),
        "wikiPagesKept": inventory.at("shared").at("wiki").at("pageCount").clone(),
        "projectsToShare": shared_projects.len(),
    });

    let requires_delete_confirmation = !deleting.is_empty();
    let confirm = input.text("confirmDelete").map_or("", js::trim);
    let delete_confirmed = !requires_delete_confirmation || confirm == DELETE_CONFIRM_PHRASE;
    if truthy(input.at("requireConfirmation")) && requires_delete_confirmation && !delete_confirmed {
        errors.push(format!("Type {DELETE_CONFIRM_PHRASE} to confirm deleting {} bot{}.", deleting.len(), plural(deleting.len())));
    }

    let mut warnings: Vec<String> = Vec::new();
    if vault_count > 0.0 {
        let shown = js::number(vault_count);
        warnings.push(format!(
            "{shown} vault secret{} will remain encrypted locally on this computer and will not be sent over the network.",
            if vault_count == 1.0 { "" } else { "s" }
        ));
    }
    let group_count = js::to_number(inventory.at("shared").at("groupChats").at("count"));
    if group_count > 0.0 && (!moving.is_empty() || !deleting.is_empty()) {
        warnings.push(format!(
            "{} local group chat{} will lose moved or deleted participants. After the snapshot, topic channels need at least one local agent to stay. Other groups need two.",
            js::number(group_count),
            if group_count == 1.0 { "" } else { "s" }
        ));
    }
    let routines = js::to_number(&routines_moving);
    if routines > 0.0 {
        warnings.push(format!(
            "{} routine{} will be disabled on this computer before being enabled on the destination host so nothing runs twice.",
            js::number(routines),
            if routines == 1.0 { "" } else { "s" }
        ));
    }

    Ok(json!({
        "valid": errors.is_empty(),
        "errors": errors,
        "warnings": warnings,
        "nodeName": node_name,
        "sharedProjects": shared_projects,
        "botPlans": bot_plans,
        "counts": counts,
        "requiresDeleteConfirmation": requires_delete_confirmation,
        "deleteConfirmationPhrase": DELETE_CONFIRM_PHRASE,
        "deleteConfirmed": delete_confirmed,
        "snapshotDir": dir.join(SNAPSHOTS_DIR).to_string_lossy(),
    }))
}
