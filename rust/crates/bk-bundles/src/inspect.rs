//! What this computer holds, grouped into bots and what is shared. Follows `inspectLocalWorkspace` in `node-convert.mjs`.
//! Vault secrets are never in it: only labels and kinds, and a note that they stay here.

use std::{collections::HashSet, fs, path::Path};

use bk_base::{Json, Value, js, json};
use bk_convert::{
    plan::summarize_job,
    snapshot::list_conversion_snapshots,
    text::{safe_text, units_compare},
};
use bk_state::Docs;

use crate::{
    export::{has_continuity_data, traces},
    goals::bot_goals,
    skills::list_custom_skill_dirs,
    view::{View, all_messages, has_proactive_card_ref},
};

/// What the node host keeps that the inventory shows.
pub struct NodeFacts {
    pub shared_projects: Vec<String>,
    pub last_job: Option<Value>,
}

fn wiki_pages(view: &View<'_>) -> Vec<String> {
    if let Some(pages) = view.hooks.wiki_pages() {
        return pages;
    }
    let root = view.dir().join("wiki");
    let mut pages = Vec::new();
    fn walk(dir: &Path, prefix: &str, out: &mut Vec<String>) {
        let Ok(read) = fs::read_dir(dir) else { return };
        for entry in read.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if name.starts_with('.') {
                continue;
            }
            let rel = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
            match entry.file_type() {
                Ok(kind) if kind.is_dir() => walk(&dir.join(&name), &rel, out),
                Ok(kind) if kind.is_file() && name.ends_with(".md") => out.push(rel),
                _ => {}
            }
        }
    }
    if root.exists() {
        walk(&root, "", &mut pages);
    }
    pages.sort_by(|a, b| units_compare(a, b));
    pages
}

/// The inventory of this computer.
pub fn inspect(view: &View<'_>, facts: &NodeFacts, now: i64) -> Value {
    let custom = list_custom_skill_dirs(view.dir());
    let linked = view.state.key("integrations").list("skillFolders").len();
    let plugin_rows = view.plugin_records();
    let wiki = wiki_pages(view);
    let vault = view.hooks.vault();
    let vault_entries: Vec<Value> = vault
        .entries
        .iter()
        .map(|(id, entry)| {
            let label = safe_text(entry.at("label"), 120);
            let kind = safe_text(entry.at("kind"), 40);
            json!({
                "id": id,
                "label": if label.is_empty() { id.clone() } else { label },
                "kind": if kind.is_empty() { "secret".to_owned() } else { kind },
                "owner": safe_text(entry.at("owner"), 120),
            })
        })
        .collect();
    let shared: HashSet<&str> = facts.shared_projects.iter().map(String::as_str).collect();
    let projects: Vec<Value> = view
        .state
        .docs(Docs::Projects)
        .iter()
        .map(|project| {
            let folder = project.text("folder").unwrap_or_default();
            json!({
                "id": project.at("id").clone(),
                "name": project.at("name").clone(),
                "folder": if project.at("folder").is_null() { json!("") } else { project.at("folder").clone() },
                "hasFolder": json::truthy(project.at("folder")) && !js::trim(folder).is_empty(),
                "shared": project.text("id").is_some_and(|id| shared.contains(id)),
            })
        })
        .collect();

    let mut switches = view.switches();
    let mut bots: Vec<Value> = Vec::new();
    for bot in view.state.bots() {
        let chats = view.owned_chats(&bot.id);
        let schedules: Vec<&Value> = chats.iter().flat_map(|chat| chat.schedules.iter().flatten()).collect();
        let active = schedules.iter().filter(|schedule| !schedule.no("enabled")).count();
        let message_count: usize = chats.iter().map(|chat| chat.messages.len()).sum();
        let memory = view.memory(&bot.id);
        let entries = if memory.is_empty() { 0 } else { memory.split('\n').map(js::trim).filter(|line| !line.is_empty()).count() };
        let profiles = view.profile_map(&bot.id);
        let panels = view.bot_panels(&bot.id);
        let refs = view.project_refs(&bot.id, &chats, &panels, &facts.shared_projects);
        let enabled_skills: Vec<String> = custom.iter().filter(|(name, _)| !switches.is_off(&bot.id, name)).map(|(name, _)| name.clone()).collect();
        let bot_plugins: Vec<Value> = plugin_rows
            .iter()
            .filter(|row| row.yes("enabled") && (row.text("bots") == Some("all") || row.list("bots").iter().any(|id| id.as_str() == Some(bot.id.as_str()))))
            .map(|row| json!({ "id": row.at("id").clone(), "name": row.filled("name").map(Value::from).unwrap_or_else(|| row.at("id").clone()) }))
            .collect();
        let group_chat_count =
            view.state.chats().iter().filter(|chat| bk_core::rules::is_group(chat) && chat.bot_ids.as_ref().is_some_and(|ids| ids.contains(&bot.id))).count();
        let trace_text = traces(view, &bot.id, now);
        let trace_count = trace_text.split('\n').filter(|line| !line.is_empty()).count();
        let card_refs: usize = chats.iter().map(|chat| all_messages(chat).iter().filter(|message| has_proactive_card_ref(message)).count()).sum();
        let mut zones: Vec<Value> = Vec::new();
        for schedule in &schedules {
            let zone = schedule.at("timezone");
            if json::truthy(zone) && !zones.contains(zone) {
                zones.push(zone.clone());
            }
        }
        bots.push(json!({
            "id": bot.id,
            "name": bot.name,
            "role": bot.role.clone().unwrap_or_default(),
            "summary": bot.extra.get("summary").filter(|summary| !summary.is_null()).cloned().unwrap_or_else(|| json!("")),
            "look": bot.extra.get("look").filter(|look| !look.is_null()).cloned().unwrap_or(Value::Null),
            "hidden": bot.hidden == Some(true),
            "teamwork": bot.extra.get("teamwork") != Some(&Value::Bool(false)),
            "chatCount": chats.len(),
            "messageCount": message_count,
            "groupChatCount": group_chat_count,
            "routineCount": schedules.len(),
            "activeRoutineCount": active,
            "routineTimezones": zones,
            "memoryBytes": memory.len(),
            "memoryEntries": entries,
            "profileFiles": profiles.keys().cloned().collect::<Vec<_>>(),
            "panelCount": panels.len(),
            "traceCount": trace_count,
            "proactiveCardRefCount": card_refs,
            "requiresExtendedReceipt": trace_count > 0 || card_refs > 0,
            "goalCount": bot_goals(view.state, &bot.id).len(),
            "hasContinuityData": has_continuity_data(view, &bot.id),
            "skillCount": enabled_skills.len(),
            "skills": enabled_skills,
            "plugins": bot_plugins,
            "projectRefs": refs,
        }));
    }

    let group_chats: Vec<Value> = view
        .state
        .chats()
        .iter()
        .filter(|chat| bk_core::rules::is_group(chat))
        .map(|chat| {
            json!({
                "id": chat.id,
                "title": chat.title.as_deref().filter(|title| !title.is_empty()).unwrap_or("Group chat"),
                "botIds": chat.bot_ids.clone().unwrap_or_default(),
                "messageCount": chat.messages.len(),
            })
        })
        .collect();

    let panels = view.state.docs(Docs::Panels);
    let bot_owned = panels.iter().filter(|panel| bots.iter().any(|bot| bot.at("id") == panel.at("botId"))).count();
    let snapshots = list_conversion_snapshots(view.dir());
    let latest = snapshots.iter().find(|item| item.text("status") == Some("active")).cloned().unwrap_or(Value::Null);

    json!({
        "hasLocalData": !bots.is_empty() || !view.state.chats().is_empty(),
        "bots": bots,
        "shared": {
            "wiki": {
                "pageCount": wiki.len(),
                "pages": wiki.iter().take(50).collect::<Vec<_>>(),
                "note": "Shared wiki pages remain on this computer and are never deleted during conversion.",
            },
            "skills": {
                "customCount": custom.len(),
                "linkedCount": linked,
                "names": custom.iter().map(|(name, _)| name.clone()).collect::<Vec<_>>(),
            },
            "plugins": {
                "count": plugin_rows.len(),
                "items": plugin_rows.iter().map(|row| json!({
                    "id": row.at("id").clone(),
                    "name": row.filled("name").map(Value::from).unwrap_or_else(|| row.at("id").clone()),
                    "enabled": json::truthy(row.at("enabled")),
                    "bots": if row.text("bots") == Some("all") { json!("all") } else { Value::Array(row.list("bots").to_vec()) },
                })).collect::<Vec<_>>(),
            },
            "panels": { "count": panels.len(), "botOwnedCount": bot_owned, "otherCount": panels.len() - bot_owned },
            "vault": {
                "count": vault_entries.len(),
                "locked": vault.locked,
                "entries": vault_entries,
                "note": "Vault secrets stay encrypted locally on this computer and are never sent in plaintext over the network.",
            },
            "projects": { "count": projects.len(), "items": projects },
            "groupChats": { "count": group_chats.len(), "items": group_chats },
        },
        "snapshot": latest,
        "activeJob": facts.last_job.as_ref().map(summarize_job).unwrap_or(Value::Null),
    })
}
