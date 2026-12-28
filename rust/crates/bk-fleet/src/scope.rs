//! The unified snapshot: another computer's entities given scoped ids, the local ones tagged, and
//! both composed into one state. It follows `scopeRemoteSnapshot`, `tagLocalSnapshot`,
//! `composeUnifiedDesktopState` and `mergeUnifiedDesktopSpaces` of `desktop/desktop/unified-hosts.mjs`.
//!
//! A JS spread keeps the place of a key that is already there and puts a new key last. A
//! `serde_json` map with ordered keys does the same on `insert`, so the code below is written in the
//! order the JS writes it. A key the JS sets to `undefined` is taken away, as `JSON.stringify` does.

use std::cmp::Ordering;
use std::collections::{HashMap, HashSet};

use bk_base::json::{self, Json, JsonMut, Map, Value};
use serde_json::json;

use crate::ids::{LOCAL_HOST_ID, is_mergeable_builtin_space, merged_builtin_space_id, scope_id, unscope_id};
use crate::js::{Scope, by_difference, each_object, has_text, is_list, items, map_keys, number_of, scope_fields, scope_list, scoped, sort_by_js, spread};

/// Scopes a chat message's references: live snapshots, older pages and queued cards all name the same
/// computer's bots. An external principal's id and a cross-device sender's own ids are not local bot ids.
pub(crate) fn scope_chat_message(message: &Value, s: Scope) -> Value {
    let Value::Object(source) = message else { return message.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["botId", "runId", "steeredRunId"], s);
    if has_text(source.at("agent").at("botId")) {
        scope_fields_in(&mut out, "agent", &["botId"], s);
    }
    let sender = |from: &mut Map| {
        scope_fields(from, &["botId"], s);
        scope_fields(from, &["chatId"], s);
    };
    if source.at("handoffFrom").text("via") == Some("thread")
        && let Some(Value::Object(from)) = out.get_mut("handoffFrom")
    {
        sender(from);
    }
    let from = source.at("from");
    if from.text("kind") == Some("bot")
        && from.text("via") != Some("remote")
        && !json::truthy(from.at("hostId"))
        && let Some(Value::Object(from)) = out.get_mut("from")
    {
        sender(from);
    }
    if json::truthy(source.at("actionCard")) {
        let card = scope_action_card(source.at("actionCard"), s);
        out.insert("actionCard".into(), card);
    }
    if let Some(Value::Object(card)) = out.get_mut("projectCard") {
        scope_fields(card, &["chatId", "taskId", "botId"], s);
    }
    Value::Object(out)
}

fn scope_fields_in(object: &mut Map, key: &str, keys: &[&str], s: Scope) {
    if let Some(Value::Object(inner)) = object.get_mut(key) {
        scope_fields(inner, keys, s);
    }
}

/// A reply routes by request id. A worker opens by chat id and an opaque, chat-local job id.
pub(crate) fn scope_request(request: &mut Map, s: Scope) {
    scope_fields(request, &["id", "chatId", "botId"], s);
    scope_fields_in(request, "worker", &["parentBotId"], s);
}

pub(crate) fn scope_child(child: &mut Map, s: Scope) {
    scope_fields(child, &["chatId", "runId", "botId", "workerBotId"], s);
    if child.yes("delegated") {
        scope_list(child, "requests", s);
    }
}

/// The bots a turn names besides its own. The window finds each by its id in the one view, and calls one it can't find "A bot".
fn scope_run_bots(run: &mut Map, s: Scope) {
    scope_list(run, "speakers", s);
    for key in ["steps", "reasoning", "failures"] {
        each_object(run, key, |one| scope_fields(one, &["botId"], s));
    }
    for key in ["calls", "teamwork", "taskHandoffs"] {
        each_object(run, key, |one| {
            scope_fields(one, &["fromBotId"], s);
            // A tool that ran on a computer ("node:…") is no bot, and one asked on a third computer isn't this one's.
            if !one.at("botId").as_str().is_some_and(|id| id.starts_with("node:")) && !json::truthy(one.at("remote")) {
                scope_fields(one, &["botId"], s);
            }
        });
    }
    // The card of a handoff finds its task, and that one's chat, in the lists of the one view.
    each_object(run, "taskHandoffs", |handoff| scope_fields(handoff, &["taskId", "chatId"], s));
}

/// A bot that wrote or changed something in a channel. Goals, people and guests keep their ids: they are named with their channel.
fn scope_channel_author(author: &mut Value, s: Scope) {
    if let Value::Object(author) = author
        && author.get("kind").and_then(Value::as_str) == Some("bot")
    {
        scope_fields(author, &["id"], s);
    }
}

/// The members and Lead in a channel's details.
pub(crate) fn scope_channel_bots(part: &mut Value, s: Scope) {
    if let Value::Object(part) = part {
        scope_list(part, "botIds", s);
        scope_fields(part, &["leadId"], s);
    }
}

/// The chats and bots of a repository's branches.
pub(crate) fn scope_repo(repo: &mut Map, s: Scope) {
    each_object(repo, "branches", |branch| scope_fields(branch, &["chatId", "botId"], s));
}

pub(crate) fn scope_shared_goal(goal: &mut Map, s: Scope) {
    for key in ["author", "updatedBy"] {
        if let Some(author) = goal.get_mut(key) {
            scope_channel_author(author, s);
        }
    }
}

/// The bots and chats in a channel's own fields of a project.
fn scope_project_channel(project: &mut Map, s: Scope) {
    if let Some(Value::Object(channel)) = project.get_mut("channel") {
        scope_fields(channel, &["chatId"], s);
        scope_list(channel, "botIds", s);
    }
    each_object(project, "goals", |goal| scope_shared_goal(goal, s));
    if let Some(Value::Object(repo)) = project.get_mut("repo") {
        scope_repo(repo, s);
    }
}

/// What a channel call answers, with its computer's bots and chats scoped.
pub(crate) fn scope_channel_answer(method: &str, result: &Value, s: Scope) -> Value {
    // The names of repositories are no ids of that computer.
    if method == "channelWork.repositories" {
        return result.clone();
    }
    let mut out = result.clone();
    match &mut out {
        Value::String(_) => return scoped(result, s),
        Value::Array(entries) => {
            for entry in entries {
                let Value::Object(entry) = entry else { continue };
                if let Some(author) = entry.get_mut("author") {
                    scope_channel_author(author, s);
                }
                if entry.get("what").and_then(Value::as_str) == Some("details") {
                    for key in ["before", "after"] {
                        if let Some(part) = entry.get_mut(key) {
                            scope_channel_bots(part, s);
                        }
                    }
                }
            }
        }
        Value::Object(answer) => {
            if json::truthy(result.at("conflict")) {
                let current = scope_channel_answer(method, result.at("conflict").at("current"), s);
                return json!({ "conflict": { "current": current } });
            }
            match method {
                "channelWork.update" => scope_channel_bots(&mut out, s),
                "channelWork.saveGoal" | "channelWork.removeGoal" => scope_shared_goal(answer, s),
                _ => scope_repo(answer, s),
            }
        }
        _ => {}
    }
    out
}

/// An action card's references to what it dispatched.
pub(crate) fn scope_action_card(card: &Value, s: Scope) -> Value {
    let Value::Object(source) = card else { return card.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["dispatchedChatId", "dispatchedBotId"], s);
    scope_fields_in(&mut out, "dispatch", &["botId"], s);
    Value::Object(out)
}

/// A channel connection, with the computer it belongs to.
pub(crate) fn scope_channel(connection: &Value, s: Scope, meta: Option<&Map>) -> Value {
    let Value::Object(source) = connection else { return connection.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["id"], s);
    if has_text(source.at("botId")) && !has_text(source.at("botHostId")) {
        scope_fields(&mut out, &["botId"], s);
    }
    each_object(&mut out, "pendingPairings", |pairing| scope_fields(pairing, &["connectionId"], s));
    if let Some(meta) = meta {
        spread(&mut out, meta);
    }
    Value::Object(out)
}

/// A workflow, with the references of its nodes.
pub(crate) fn scope_workflow(workflow: &Value, s: Scope, meta: Option<&Map>) -> Value {
    let Value::Object(source) = workflow else { return workflow.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["id", "projectId"], s);
    each_object(&mut out, "nodes", |node| {
        if let Some(Value::Object(config)) = node.get_mut("config") {
            scope_fields(config, &["botId", "chatId", "routineChatId", "taskId"], s);
        }
    });
    if let Some(meta) = meta {
        spread(&mut out, meta);
    }
    Value::Object(out)
}

/// A workflow run.
pub(crate) fn scope_workflow_run(run: &Value, s: Scope, meta: Option<&Map>) -> Value {
    let Value::Object(source) = run else { return run.clone() };
    let mut out = source.clone();
    scope_fields(&mut out, &["id", "workflowId"], s);
    if let Some(meta) = meta {
        spread(&mut out, meta);
    }
    Value::Object(out)
}

/// A pipeline's id on another computer: a built-in pipeline ("builtin:…") is the same on every one, a
/// workflow's is scoped.
pub(crate) fn scope_pipeline_id(id: &str, s: Scope) -> String {
    if id.starts_with("builtin:") { id.to_owned() } else { s(id) }
}

fn scope_pipeline_field(object: &mut Map, key: &str, s: Scope) {
    if let Some(Value::String(id)) = object.get_mut(key).filter(|held| has_text(held)) {
        *id = scope_pipeline_id(id, s);
    }
}

fn tag_list(list: &Value, tag: &Map) -> Value {
    match list {
        Value::Array(entries) => Value::Array(
            entries
                .iter()
                .map(|item| match item {
                    Value::Object(object) => {
                        let mut tagged = object.clone();
                        spread(&mut tagged, tag);
                        Value::Object(tagged)
                    }
                    other => other.clone(),
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

/// Tags local entities with `hostId` and `hostName` without altering any ids.
pub fn tag_local_snapshot(snapshot: &Value, host_name: &str, host_id: &str) -> Value {
    let Value::Object(snap) = snapshot else { return snapshot.clone() };
    let mut tag = Map::new();
    tag.insert("hostId".into(), host_id.into());
    tag.insert("hostName".into(), host_name.into());
    let mut out = snap.clone();
    let always = |out: &mut Map, key: &str| {
        let list = match snap.get(key) {
            None | Some(Value::Null) => Value::Array(Vec::new()),
            Some(other) => other.clone(),
        };
        out.insert(key.into(), tag_list(&list, &tag));
    };
    let when_list = |out: &mut Map, key: &str| {
        if is_list(snap, key) {
            out.insert(key.into(), tag_list(snap.at(key), &tag));
        }
    };
    always(&mut out, "bots");
    always(&mut out, "sections");
    when_list(&mut out, "chatSections");
    always(&mut out, "chats");
    always(&mut out, "runs");
    always(&mut out, "requests");
    when_list(&mut out, "childWork");
    always(&mut out, "tasks");
    when_list(&mut out, "workflows");
    when_list(&mut out, "workflowRuns");
    when_list(&mut out, "channels");
    always(&mut out, "projects");
    always(&mut out, "panels");
    always(&mut out, "board");
    when_list(&mut out, "spaces");
    when_list(&mut out, "templates");
    Value::Object(out)
}

/// How a computer is described to the snapshot it owns.
#[derive(Clone, Debug, Default)]
pub struct RemoteMeta<'a> {
    /// The computer's id.
    pub host_id: &'a str,
    /// Its name; "Computer" when empty.
    pub host_name: &'a str,
    /// Whether this person is a member there, not its owner.
    pub member: bool,
    /// The team it belongs to.
    pub team: &'a str,
}

fn each_item(snapshot: &Map, key: &str) -> Vec<Map> {
    items(snapshot, key).into_iter().filter_map(|item| if let Value::Object(object) = item { Some(object) } else { None }).collect()
}

fn objects(list: Vec<Map>) -> Value {
    Value::Array(list.into_iter().map(Value::Object).collect())
}

fn put_meta(out: &mut Map, meta: &Map) {
    spread(out, meta);
}

/// Rewrites all entity ids and cross-references in another computer's snapshot so they can be merged
/// into a unified state without colliding with the local one or another computer's.
pub fn scope_remote_snapshot(snapshot: &Value, remote: &RemoteMeta) -> Value {
    let Value::Object(snap) = snapshot else { return snapshot.clone() };
    if remote.host_id.is_empty() || remote.host_id == LOCAL_HOST_ID {
        return snapshot.clone();
    }
    let host_id = remote.host_id;
    let s_fn = |id: &str| scope_id(host_id, id);
    let s: Scope = &s_fn;
    let mut meta = Map::new();
    meta.insert("hostId".into(), host_id.into());
    meta.insert("hostName".into(), (if remote.host_name.is_empty() { "Computer" } else { remote.host_name }).into());
    if remote.member {
        meta.insert("hostMember".into(), true.into());
    }
    if !remote.team.is_empty() {
        meta.insert("hostTeam".into(), remote.team.into());
    }

    let all_bots = snap.at("settings").at("access").at("allBots") != &Value::Bool(false);
    let mut bots = each_item(snap, "bots");
    for bot in &mut bots {
        scope_fields(bot, &["id"], s);
        bot.insert("hostAllBots".into(), all_bots.into());
        if bot.at("access").at("projects").as_array().is_some_and(|projects| !projects.is_empty())
            && let Some(Value::Object(access)) = bot.get_mut("access")
        {
            scope_list(access, "projects", s);
        }
        scope_fields(bot, &["sectionId"], s);
        bot.insert("primary".into(), false.into());
        put_meta(bot, &meta);
    }

    let mut sections = each_item(snap, "sections");
    for section in &mut sections {
        scope_fields(section, &["id"], s);
        put_meta(section, &meta);
    }

    let chat_sections = is_list(snap, "chatSections").then(|| {
        let mut list = each_item(snap, "chatSections");
        for section in &mut list {
            scope_fields(section, &["id"], s);
            // A section's agent rule names that computer's bots, scoped like the bots themselves.
            if let Some(Value::Object(filters)) = section.get_mut("filters") {
                scope_list(filters, "botIds", s);
            }
            put_meta(section, &meta);
        }
        list
    });

    let mut chats = each_item(snap, "chats");
    for chat in &mut chats {
        scope_fields(chat, &["id", "botId"], s);
        scope_list(chat, "botIds", s);
        scope_fields(chat, &["projectId", "sectionId"], s);
        scope_list(chat, "matchedSectionIds", s);
        scope_fields(chat, &["forkedFrom"], s);
        each_object(chat, "schedules", |schedule| {
            if json::truthy(schedule.at("deliver").at("chatId")) {
                scope_fields_in(schedule, "deliver", &["chatId"], s);
            }
        });
        if let Some(Value::Array(messages)) = chat.get_mut("messages") {
            for message in messages {
                *message = scope_chat_message(message, s);
            }
        }
        put_meta(chat, &meta);
    }

    let mut runs = each_item(snap, "runs");
    for run in &mut runs {
        scope_fields(run, &["id", "chatId", "botId"], s);
        scope_run_bots(run, s);
        if json::truthy(run.at("delivery").at("chatId")) {
            scope_fields_in(run, "delivery", &["chatId"], s);
        }
        put_meta(run, &meta);
    }

    let mut requests = each_item(snap, "requests");
    for request in &mut requests {
        scope_request(request, s);
        put_meta(request, &meta);
    }

    // A child keeps its own id: stopHelper and childWorkDetail scope it by its chat.
    let child_work = is_list(snap, "childWork").then(|| {
        let mut list = each_item(snap, "childWork");
        for child in &mut list {
            scope_child(child, s);
            put_meta(child, &meta);
        }
        list
    });

    let mut tasks = each_item(snap, "tasks");
    for task in &mut tasks {
        scope_fields(task, &["id", "botId", "chatId", "orchestratorBotId", "reviewerBotId", "orchestrationChatId", "reviewChatId", "projectId", "parentId"], s);
        // What a task is tied to names other tasks of the same host (desktop/tasks.mjs, `links`).
        scope_list(task, "dependsOn", s);
        // Its pipeline (a workflow of the same host; a built-in one is the same everywhere) and worktree thread.
        scope_pipeline_field(task, "pipelineId", s);
        scope_fields(task, &["threadChatId"], s);
        put_meta(task, &meta);
    }

    let workflows =
        is_list(snap, "workflows").then(|| snap.list("workflows").iter().map(|workflow| scope_workflow(workflow, s, Some(&meta))).collect::<Vec<_>>());
    let workflow_runs =
        is_list(snap, "workflowRuns").then(|| snap.list("workflowRuns").iter().map(|run| scope_workflow_run(run, s, Some(&meta))).collect::<Vec<_>>());
    let channels = is_list(snap, "channels").then(|| snap.list("channels").iter().map(|channel| scope_channel(channel, s, Some(&meta))).collect::<Vec<_>>());

    let mut projects = each_item(snap, "projects");
    for project in &mut projects {
        scope_fields(project, &["id"], s);
        if has_text(project.at("coordinator").at("botId")) {
            scope_fields_in(project, "coordinator", &["botId"], s);
        }
        scope_pipeline_field(project, "defaultPipelineId", s);
        scope_project_channel(project, s);
        let by = project.at("brief").at("updatedBy");
        if project.at("brief").is_object() && has_text(by) && by.as_str() != Some("person") {
            scope_fields_in(project, "brief", &["updatedBy"], s);
        }
        each_object(project, "todos", |todo| scope_fields(todo, &["id"], s));
        put_meta(project, &meta);
    }

    let mut panels = each_item(snap, "panels");
    for panel in &mut panels {
        scope_fields(panel, &["id", "botId", "chatId", "projectId"], s);
        put_meta(panel, &meta);
    }

    let mut board = each_item(snap, "board");
    for item in &mut board {
        scope_fields(item, &["id", "botId", "chatId", "parentGoalId"], s);
        scope_list(item, "linkedRoutineIds", s);
        put_meta(item, &meta);
    }

    let spaces = is_list(snap, "spaces").then(|| {
        let mut list = each_item(snap, "spaces");
        for space in &mut list {
            scope_fields(space, &["id"], s);
            each_object(space, "apps", |app| scope_fields(app, &["id"], s));
            scope_fields(space, &["projectId"], s);
            put_meta(space, &meta);
        }
        list
    });

    let templates = is_list(snap, "templates").then(|| {
        let mut list = each_item(snap, "templates");
        for template in &mut list {
            scope_fields(template, &["id"], s);
            put_meta(template, &meta);
        }
        list
    });

    let proactive = snap.at("proactive").as_object().map(|source| {
        let mut mapped = Map::new();
        if let Value::Object(held) = source.at("bots") {
            for (bot_id, entry) in held {
                let mut entry = entry.clone();
                if has_text(entry.at("chatId"))
                    && let Value::Object(object) = &mut entry
                {
                    scope_fields(object, &["chatId"], s);
                }
                mapped.insert(s(bot_id), entry);
            }
        }
        let mut out = source.clone();
        out.insert("bots".into(), Value::Object(mapped));
        out
    });

    let mut out = snap.clone();
    out.insert("bots".into(), objects(bots));
    out.insert("sections".into(), objects(sections));
    if let Some(list) = chat_sections {
        out.insert("chatSections".into(), objects(list));
    }
    out.insert("chats".into(), objects(chats));
    out.insert("runs".into(), objects(runs));
    out.insert("requests".into(), objects(requests));
    if let Some(list) = child_work {
        out.insert("childWork".into(), objects(list));
    }
    let key = |key: &str| s(key);
    let same = |value: &Value| value.clone();
    for name in ["streams", "thinking", "intents"] {
        out.insert(name.into(), map_keys(snap.at(name), key, same));
    }
    out.insert("speakers".into(), map_keys(snap.at("speakers"), key, |bot| scoped(bot, s)));
    out.insert(
        "emotes".into(),
        map_keys(snap.at("emotes"), key, |emote| {
            let mut emote = emote.clone();
            if let Value::Object(object) = &mut emote
                && has_text(object.at("botId"))
            {
                scope_fields(object, &["botId"], s);
            }
            emote
        }),
    );
    if json::truthy(snap.at("compactions")) {
        out.insert("compactions".into(), map_keys(snap.at("compactions"), key, same));
    }
    out.insert("typing".into(), map_keys(snap.at("typing"), key, same));
    out.insert(
        "queued".into(),
        map_keys(snap.at("queued"), key, |queue| match queue {
            Value::Array(messages) => Value::Array(messages.iter().map(|message| scope_chat_message(message, s)).collect()),
            other => other.clone(),
        }),
    );
    if json::truthy(snap.at("steerable")) {
        out.insert("steerable".into(), map_keys(snap.at("steerable"), key, same));
    }
    out.insert("tasks".into(), objects(tasks));
    if let Some(list) = workflows {
        out.insert("workflows".into(), Value::Array(list));
    }
    if let Some(list) = workflow_runs {
        out.insert("workflowRuns".into(), Value::Array(list));
    }
    if let Some(list) = channels {
        out.insert("channels".into(), Value::Array(list));
    }
    out.insert("projects".into(), objects(projects));
    out.insert("panels".into(), objects(panels));
    out.insert("board".into(), objects(board));
    if let Some(list) = spaces {
        out.insert("spaces".into(), objects(list));
    }
    if let Some(list) = templates {
        out.insert("templates".into(), objects(list));
    }
    if let Some(proactive) = proactive {
        out.insert("proactive".into(), Value::Object(proactive));
    }
    Value::Object(out)
}

/// One computer's spaces for [`merge_unified_desktop_spaces`].
#[derive(Clone, Debug)]
pub struct HostSpaces {
    /// The computer's id.
    pub host_id: String,
    /// Its name.
    pub host_name: String,
    /// Whether it answers now. An offline computer drops out of a merge.
    pub online: bool,
    /// Its spaces.
    pub spaces: Vec<Value>,
}

enum Slot {
    Space(Value),
    Merged(String),
}

struct Member {
    entry: Value,
    host_id: String,
    source: Value,
}

/// Merges `builtin` (today/feed/ideas/goals) with `mine: true` spaces across computers into one
/// virtual space per kind (`unified~builtin~<kind>`). Custom spaces and other people's built-ins stay
/// separate per computer. Offline computers drop out of the merge and are counted in
/// `merged.offlineCount`.
pub fn merge_unified_desktop_spaces(host_spaces: &[HostSpaces], primary_host_id: &str, offline_count: Option<usize>) -> Vec<Value> {
    let computed_offline = offline_count.unwrap_or_else(|| host_spaces.iter().filter(|host| !host.online).count());
    let mut groups: HashMap<String, Vec<Member>> = HashMap::new();
    let mut first_slot: HashSet<String> = HashSet::new();
    let mut out: Vec<Slot> = Vec::new();

    for host in host_spaces {
        for space in &host.spaces {
            if is_mergeable_builtin_space(space) {
                if !host.online {
                    continue;
                }
                let builtin = space.text("builtin").unwrap_or_default().to_owned();
                if first_slot.insert(builtin.clone()) {
                    out.push(Slot::Merged(builtin.clone()));
                }
                let mut source = Map::new();
                source.insert("hostId".into(), host.host_id.clone().into());
                source.insert("hostName".into(), host.host_name.clone().into());
                if space.has("id") {
                    source.insert("spaceId".into(), space.at("id").clone());
                    if let Some(id) = space.text("id") {
                        source.insert("rawSpaceId".into(), unscope_id(id).into());
                    } else {
                        source.insert("rawSpaceId".into(), space.at("id").clone());
                    }
                }
                source.insert("rev".into(), if space.at("rev").is_null() { 0.into() } else { space.at("rev").clone() });
                source.insert("online".into(), true.into());
                groups.entry(builtin).or_default().push(Member { entry: space.clone(), host_id: host.host_id.clone(), source: Value::Object(source) });
            } else {
                out.push(Slot::Space(space.clone()));
            }
        }
    }

    let mut result: Vec<Value> = Vec::new();
    for slot in out {
        let builtin = match slot {
            Slot::Space(space) => {
                result.push(space);
                continue;
            }
            Slot::Merged(builtin) => builtin,
        };
        let Some(group) = groups.get(&builtin).filter(|group| !group.is_empty()) else { continue };
        let primary = group.iter().find(|member| member.host_id == primary_host_id);
        let base = primary.map_or(&group[0].entry, |member| &member.entry);

        let mut seen_here = HashSet::new();
        let mut here = Vec::new();
        for member in group {
            for panel in member.entry.list("here") {
                let id = if panel.has("id") { bk_base::js::string(panel.at("id")) } else { "undefined".to_owned() };
                let panel_id = if panel.at("panelId").is_null() { String::new() } else { bk_base::js::string(panel.at("panelId")) };
                if seen_here.insert(format!("{id}:{panel_id}")) {
                    here.push(panel.clone());
                }
            }
        }
        let sum = |key: &str| group.iter().map(|member| number_of(&member.entry, &[key])).sum::<f64>();
        let total_count = sum("count");
        let total_changed = sum("changed").min(99.0);
        let total_rev = sum("rev");
        let updated_at = group
            .iter()
            .map(|member| number_of(&member.entry, &["updatedAt"]))
            .fold(0.0_f64, |most, at| if at.is_nan() || most.is_nan() { f64::NAN } else { most.max(at) });
        let pinned =
            primary.map_or_else(|| group.iter().any(|member| json::truthy(member.entry.at("pinned"))), |member| json::truthy(member.entry.at("pinned")));
        let ranks: Vec<f64> = group.iter().filter_map(|member| member.entry.at("pinRank").as_f64()).collect();
        let pin_rank = match primary.and_then(|member| member.entry.at("pinRank").as_f64()) {
            Some(rank) => Some(rank),
            None => ranks.iter().copied().reduce(f64::min),
        };

        let mut merged = base.as_object().cloned().unwrap_or_default();
        merged.shift_remove("hostId");
        merged.shift_remove("hostName");
        merged.insert("id".into(), merged_builtin_space_id(&builtin).into());
        if group.iter().all(|member| member.entry.at("apps").is_array()) {
            let apps: Vec<Value> = group.iter().flat_map(|member| member.entry.list("apps").to_vec()).collect();
            merged.insert("apps".into(), Value::Array(apps));
        } else {
            merged.shift_remove("apps");
        }
        merged.insert("builtin".into(), builtin.clone().into());
        merged.insert("mine".into(), true.into());
        merged.insert("count".into(), json::number(total_count));
        merged.insert("changed".into(), json::number(total_changed));
        merged.insert("pinned".into(), pinned.into());
        match pin_rank {
            Some(rank) if pinned => {
                merged.insert("pinRank".into(), json::number(rank));
            }
            _ => {
                merged.shift_remove("pinRank");
            }
        }
        merged.insert("here".into(), Value::Array(here));
        merged.insert("rev".into(), json::number(total_rev));
        merged.insert("updatedAt".into(), json::number(updated_at));
        let mut info = Map::new();
        info.insert("sources".into(), Value::Array(group.iter().map(|member| member.source.clone()).collect()));
        info.insert("offlineCount".into(), computed_offline.into());
        merged.insert("merged".into(), Value::Object(info));
        result.push(Value::Object(merged));
    }

    // Pinned first, by their rank, the rest as they came.
    let mut indexed: Vec<(usize, Value)> = result.into_iter().enumerate().collect();
    sort_by_js(&mut indexed, |(a_index, a), (b_index, b)| {
        let (a_pinned, b_pinned) = (json::truthy(a.at("pinned")), json::truthy(b.at("pinned")));
        let by_pin = by_difference(f64::from(u8::from(b_pinned)) - f64::from(u8::from(a_pinned)));
        if by_pin != Ordering::Equal {
            return by_pin;
        }
        if a_pinned && b_pinned {
            let rank = |space: &Value| space.at("pinRank").as_f64().unwrap_or(f64::INFINITY);
            let (ra, rb) = (rank(a), rank(b));
            if ra != rb {
                return by_difference(ra - rb);
            }
        }
        a_index.cmp(b_index)
    });
    indexed.into_iter().map(|(_, space)| space).collect()
}

/// A remote row of the unified view: the computer and the snapshot it last sent.
#[derive(Clone, Debug)]
pub struct RemoteEntry {
    /// `{ id, name, state, member?, team? }` of the computer.
    pub host: Value,
    /// What it last sent.
    pub snapshot: Value,
}

fn pool(local: &Map, key: &str) -> Vec<Value> {
    items(local, key)
}

fn assign(into: &mut Map, from: &Value) {
    if let Value::Object(from) = from {
        spread(into, from);
    }
}

/// Composes the local snapshot and all the included remote snapshots into one unified state. Local
/// entities stay first for primary-bot semantics; chats and runs are merged by time.
pub fn compose_unified_desktop_state(local_snapshot: &Value, local_name: &str, remotes: &[RemoteEntry]) -> Value {
    let local_value = tag_local_snapshot(local_snapshot, local_name, LOCAL_HOST_ID);
    let local = local_value.as_object().cloned().unwrap_or_default();
    let scoped_remotes: Vec<Value> = remotes
        .iter()
        .map(|entry| {
            let host = &entry.host;
            scope_remote_snapshot(
                &entry.snapshot,
                &RemoteMeta {
                    host_id: host.text("id").unwrap_or(""),
                    host_name: host.text("name").unwrap_or(""),
                    member: host.at("member") == &Value::Bool(true),
                    team: host.text("team").unwrap_or(""),
                },
            )
        })
        .collect();

    let mut bots = pool(&local, "bots");
    let mut sections = pool(&local, "sections");
    let mut chat_sections = is_list(&local, "chatSections").then(|| pool(&local, "chatSections"));
    let mut chats = pool(&local, "chats");
    let mut runs = pool(&local, "runs");
    let mut requests = pool(&local, "requests");
    let mut child_work = is_list(&local, "childWork").then(|| pool(&local, "childWork"));
    let mut streams = local.at("streams").as_object().cloned().unwrap_or_default();
    let mut thinking = local.at("thinking").as_object().cloned().unwrap_or_default();
    let mut intents = local.at("intents").as_object().cloned().unwrap_or_default();
    let mut speakers = local.at("speakers").as_object().cloned().unwrap_or_default();
    let mut emotes = local.at("emotes").as_object().cloned().unwrap_or_default();
    let mut compactions = local.at("compactions").as_object().cloned().unwrap_or_default();
    let mut typing = local.at("typing").as_object().cloned().unwrap_or_default();
    let mut queued = local.at("queued").as_object().cloned().unwrap_or_default();
    let mut steerable = if json::truthy(local.at("steerable")) { local.at("steerable").as_object().cloned().unwrap_or_default() } else { Map::new() };
    let mut tasks = pool(&local, "tasks");
    let mut workflows = is_list(&local, "workflows").then(|| pool(&local, "workflows"));
    let mut workflow_runs = is_list(&local, "workflowRuns").then(|| pool(&local, "workflowRuns"));
    let mut channels = is_list(&local, "channels").then(|| pool(&local, "channels"));
    let mut projects = pool(&local, "projects");
    let mut panels = pool(&local, "panels");
    let mut board = pool(&local, "board");
    let local_spaces = is_list(&local, "spaces").then(|| pool(&local, "spaces"));
    let remote_spaces: Vec<(usize, Option<Vec<Value>>)> = scoped_remotes
        .iter()
        .enumerate()
        .map(|(index, remote)| (index, remote.as_object().filter(|remote| is_list(remote, "spaces")).map(|remote| pool(remote, "spaces"))))
        .collect();
    let any_spaces = local_spaces.is_some() || remote_spaces.iter().any(|(_, spaces)| spaces.is_some());
    let offline_count = remotes.iter().filter(|entry| entry.host.text("state") != Some("online")).count();
    let spaces = any_spaces.then(|| {
        let mut hosts = Vec::new();
        if let Some(spaces) = local_spaces {
            hosts.push(HostSpaces { host_id: LOCAL_HOST_ID.into(), host_name: local_name.into(), online: true, spaces });
        }
        for (index, spaces) in remote_spaces {
            if let Some(spaces) = spaces {
                let host = &remotes[index].host;
                hosts.push(HostSpaces {
                    host_id: host.text("id").unwrap_or_default().into(),
                    host_name: host.text("name").unwrap_or_default().into(),
                    online: host.text("state") == Some("online"),
                    spaces,
                });
            }
        }
        merge_unified_desktop_spaces(&hosts, LOCAL_HOST_ID, Some(offline_count))
    });
    let mut templates = pool(&local, "templates");
    let mut proactive_bots = local.at("proactive").at("bots").as_object().cloned().unwrap_or_default();
    let mut has_proactive = json::truthy(local.at("proactive"));
    // As on the phone, a send on any included computer refreshes the visible artifact paths.
    let mut artifact_revision = number_of(local.at("artifacts"), &["revision"]);

    for remote in &scoped_remotes {
        let Value::Object(remote) = remote else { continue };
        if let Some(revision) = remote.at("artifacts").at("revision").as_f64().filter(|revision| revision.is_finite()) {
            artifact_revision += revision;
        }
        bots.extend(items(remote, "bots"));
        sections.extend(items(remote, "sections"));
        if is_list(remote, "chatSections") {
            chat_sections.get_or_insert_with(Vec::new).extend(items(remote, "chatSections"));
        }
        chats.extend(items(remote, "chats"));
        runs.extend(items(remote, "runs"));
        requests.extend(items(remote, "requests"));
        if is_list(remote, "childWork") {
            child_work.get_or_insert_with(Vec::new).extend(items(remote, "childWork"));
        }
        assign(&mut streams, remote.at("streams"));
        assign(&mut thinking, remote.at("thinking"));
        assign(&mut intents, remote.at("intents"));
        assign(&mut speakers, remote.at("speakers"));
        assign(&mut emotes, remote.at("emotes"));
        assign(&mut compactions, remote.at("compactions"));
        assign(&mut typing, remote.at("typing"));
        assign(&mut queued, remote.at("queued"));
        if json::truthy(remote.at("steerable")) {
            assign(&mut steerable, remote.at("steerable"));
        }
        tasks.extend(items(remote, "tasks"));
        if is_list(remote, "workflows") {
            workflows.get_or_insert_with(Vec::new).extend(items(remote, "workflows"));
        }
        if is_list(remote, "workflowRuns") {
            workflow_runs.get_or_insert_with(Vec::new).extend(items(remote, "workflowRuns"));
        }
        if is_list(remote, "channels") {
            channels.get_or_insert_with(Vec::new).extend(items(remote, "channels"));
        }
        projects.extend(items(remote, "projects"));
        panels.extend(items(remote, "panels"));
        board.extend(items(remote, "board"));
        templates.extend(items(remote, "templates"));
        if json::truthy(remote.at("proactive")) {
            has_proactive = true;
            assign(&mut proactive_bots, remote.at("proactive").at("bots"));
        }
    }

    // Keep the newest chats and runs at the top across all computers.
    sort_by_js(&mut chats, |a, b| by_difference(number_of(b, &["updated", "created"]) - number_of(a, &["updated", "created"])));
    sort_by_js(&mut runs, |a, b| by_difference(number_of(b, &["time"]) - number_of(a, &["time"])));
    sort_by_js(&mut requests, |a, b| by_difference(number_of(a, &["time"]) - number_of(b, &["time"])));
    if let Some(list) = workflow_runs.as_mut() {
        sort_by_js(list, |a, b| by_difference(number_of(b, &["startedAt", "createdAt"]) - number_of(a, &["startedAt", "createdAt"])));
    }

    let mut inbox_members = Map::new();
    let mut model_picker = Map::new();
    for entry in remotes {
        let host_key = bk_base::js::string(entry.host.at("id"));
        let me = entry.snapshot.at("team").at("me");
        if json::truthy(me.at("memberId")) && json::truthy(me.at("role").at("perms")) {
            let perms = me.at("role").at("perms");
            let mut kept = Map::new();
            for key in ["agents", "chats", "today", "tasks", "projects", "workflows"] {
                if perms.has(key) {
                    kept.insert(key.into(), perms.at(key).clone());
                }
            }
            let mut member = Map::new();
            member.insert("memberId".into(), me.at("memberId").clone());
            member.insert("perms".into(), Value::Object(kept));
            inbox_members.insert(host_key.clone(), Value::Object(member));
        }
        let mut defaults = Map::new();
        for key in ["model", "fastMode", "backupModel", "routineModel", "subagentModel", "computerUseModel", "avatarModel", "compactionModel", "upkeepModel"] {
            if entry.snapshot.at("settings").has(key) {
                defaults.insert(key.into(), entry.snapshot.at("settings").at(key).clone());
            }
        }
        let mut picker = Map::new();
        picker.insert("defaults".into(), Value::Object(defaults));
        if json::truthy(me) {
            if me.has("memberId") {
                picker.insert("memberId".into(), me.at("memberId").clone());
            }
            let perms = me.at("role").at("perms");
            for key in ["agents", "today"] {
                if perms.has(key) {
                    picker.insert(key.into(), perms.at(key).clone());
                }
            }
        }
        model_picker.insert(host_key, Value::Object(picker));
    }

    let mut out = local.clone();
    // A private store belongs to one computer, not to every chat in this view.
    out.shift_remove("improvement");
    let mut artifacts = Map::new();
    artifacts.insert("revision".into(), json::number(artifact_revision));
    out.insert("artifacts".into(), Value::Object(artifacts));
    out.insert("inboxMembers".into(), Value::Object(inbox_members));
    out.insert("modelPickerHosts".into(), Value::Object(model_picker));
    out.insert("bots".into(), Value::Array(bots));
    out.insert("sections".into(), Value::Array(sections));
    if let Some(list) = chat_sections {
        out.insert("chatSections".into(), Value::Array(list));
    }
    out.insert("chats".into(), Value::Array(chats));
    out.insert("runs".into(), Value::Array(runs));
    out.insert("requests".into(), Value::Array(requests));
    if let Some(list) = child_work {
        out.insert("childWork".into(), Value::Array(list));
    }
    for (name, map) in [
        ("streams", streams),
        ("thinking", thinking),
        ("intents", intents),
        ("speakers", speakers),
        ("emotes", emotes),
        ("compactions", compactions),
        ("typing", typing),
        ("queued", queued),
    ] {
        out.insert(name.into(), Value::Object(map));
    }
    if !steerable.is_empty() {
        out.insert("steerable".into(), Value::Object(steerable));
    }
    out.insert("tasks".into(), Value::Array(tasks));
    if let Some(list) = workflows {
        out.insert("workflows".into(), Value::Array(list));
    }
    if let Some(list) = workflow_runs {
        out.insert("workflowRuns".into(), Value::Array(list));
    }
    if let Some(list) = channels {
        out.insert("channels".into(), Value::Array(list));
    }
    out.insert("projects".into(), Value::Array(projects));
    out.insert("panels".into(), Value::Array(panels));
    out.insert("board".into(), Value::Array(board));
    if let Some(list) = spaces {
        out.insert("spaces".into(), Value::Array(list));
    }
    out.insert("templates".into(), Value::Array(templates));
    if has_proactive {
        let mut proactive = match local.at("proactive") {
            Value::Object(held) if json::truthy(local.at("proactive")) => held.clone(),
            _ => {
                let mut fallback = Map::new();
                fallback.insert("enabled".into(), false.into());
                fallback.insert("chatMode".into(), "main".into());
                fallback
            }
        };
        proactive.insert("bots".into(), Value::Object(proactive_bots));
        out.insert("proactive".into(), Value::Object(proactive));
    }
    Value::Object(out)
}

// `JsonMut` is used for `put` in callers; keep the trait in scope for them.
#[allow(unused_imports)]
use JsonMut as _;
