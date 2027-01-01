//! The owner's log of what the team did.
//!
//! Follows mobile/link-host/team-events.mjs. The log keeps decisions, never arguments, messages,
//! links, tokens, file names or notes.

use std::{collections::HashSet, sync::LazyLock};

use bk_base::{Map, Value, js, now_ms, uuid};
use regex::Regex;

use crate::dynamic::{D, greater, keys_of, object_from, put_defined, strict_equals, string_of};

/// How many events the log keeps; the oldest go first.
pub const EVENT_LIMIT: usize = 500;

/// The calls that are logged, and the words the log uses for them.
const LABELS: &[(&str, &str)] = &[
    ("send", "Sent a message"),
    ("stop", "Stopped a turn"),
    ("sendNow", "Released a queued message"),
    ("unqueue", "Removed a queued message"),
    ("createChat", "Started a chat"),
    ("createGroupChat", "Started a group chat"),
    ("createTopicChannel", "Created a channel"),
    ("updateTopicChannel", "Updated a channel"),
    ("deleteChat", "Deleted a chat"),
    ("forkChat", "Forked a chat"),
    ("exportChatText", "Exported a chat"),
    ("respond", "Answered a request"),
    ("saveWikiPage", "Edited a wiki page"),
    ("channelWork.saveGoal", "Changed a channel goal"),
    ("channelWork.removeGoal", "Removed a channel goal"),
    ("addTodo", "Added a checklist item"),
    ("updateTodo", "Changed a checklist item"),
    ("moveTodo", "Moved a checklist item"),
    ("deleteTodo", "Removed a checklist item"),
    ("addProjectArtifact", "Shared a file"),
    ("removeProjectArtifact", "Unshared a file"),
    ("artifacts.read", "Read an attachment"),
    ("saveTask", "Saved a task"),
    ("moveTask", "Moved a task"),
    ("reviewTask", "Reviewed a task"),
    ("taskStageGate", "Decided a gate"),
    ("interjectTask", "Intervened in a task"),
    ("deleteTask", "Deleted a task"),
    ("moveTaskStage", "Changed a task stage"),
    ("workflowCreate", "Created a workflow"),
    ("workflowUpdate", "Changed a workflow"),
    ("workflowDelete", "Deleted a workflow"),
    ("workflowRun", "Started a workflow"),
    ("workflowCancelRun", "Cancelled a workflow"),
    ("workflowRetryRun", "Retried a workflow"),
    ("workflowPause", "Paused a workflow"),
    ("workflowResume", "Resumed a workflow"),
    ("workflowRespondApproval", "Reviewed a workflow"),
    ("createRoutine", "Created a routine"),
    ("updateRoutine", "Changed a routine"),
    ("deleteRoutine", "Deleted a routine"),
    ("setRoutineEnabled", "Changed a routine schedule"),
    ("runRoutine", "Started a routine"),
    ("changeSchedule", "Changed a schedule"),
    ("addBot", "Added a bot"),
    ("updateBot", "Changed a bot"),
    ("deleteBot", "Removed a bot"),
    ("setBotAccess", "Changed bot access"),
    ("saveSkill", "Saved a skill"),
    ("removeSkill", "Removed a skill"),
    ("plugins.install", "Installed a plugin"),
    ("plugins.uninstall", "Removed a plugin"),
    ("link.spaces.share", "Changed space access"),
    ("link.team.setAdminMode", "Changed Admin mode"),
    ("link.team.setLinkSharing", "Changed link sharing"),
    ("link.devices.remove", "Removed a device"),
    ("stopped", "Stopped active turns"),
    ("discarded", "Removed queued messages"),
    ("paused", "Paused schedules"),
    ("cancelled", "Cancelled workflow runs"),
];

/// The answers to a decision that the log names.
const DECISIONS: [&str; 13] =
    ["approved", "approve", "rejected", "reject", "changes_requested", "done", "later", "ready", "review", "blocked", "allow", "deny", "archived"];

static OBJECT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-zA-Z0-9_-]{1,100}$").expect("the pattern is valid"));

fn label_of(method: &str) -> Option<&'static str> {
    LABELS.iter().find(|(name, _)| *name == method).map(|(_, label)| *label)
}

/// An id the log may keep: letters, digits, "_" and "-", up to 100. Anything else is left out.
fn object_id(value: D) -> String {
    value.str().filter(|text| OBJECT_ID.is_match(text)).unwrap_or_default().to_owned()
}

/// What a call adds to the log, as `(what happened, which object)`, or nothing for a call that is not logged.
/// `args` are the call's arguments and `answer` what it returned.
pub fn operation(method: &str, args: &[Value], answer: Option<&Value>) -> Option<(String, String)> {
    if method == "link.device.enrollment" {
        let action = match args.first()?.as_str()? {
            "enroll" => "Enrolled a desktop",
            "revoke" => "Revoked a desktop enrollment",
            "disconnect" => "Disconnected a desktop",
            _ => return None,
        };
        return Some((action.into(), String::new()));
    }
    let label = label_of(method)?;
    let arg = |index: usize| D(args.get(index));
    // One entry per file opened: not one per part, nor one for asking what versions a page has.
    if method == "artifacts.read" && (greater(arg(1).g("offset"), D::of(&Value::from(0))) || arg(1).g("versions").truthy()) {
        return None;
    }
    let choice = if method == "workflowRespondApproval" { arg(2) } else { arg(1) };
    let decided = ["workflowRespondApproval", "reviewTask", "moveTask", "taskStageGate"].contains(&method);
    let detail = match choice.str() {
        Some(choice) if decided && DECISIONS.contains(&choice) => format!(" · {}", choice.replace('_', " ")),
        _ => String::new(),
    };
    let created = ["saveTask", "createChat", "createGroupChat", "createTopicChannel", "addBot", "createRoutine", "workflowCreate"].contains(&method);
    let target = if created {
        let answer = D(answer);
        let id = answer.g("id");
        object_id(if id.nullish() { answer } else { id })
    } else if ["saveWikiPage", "artifacts.read", "saveSkill", "removeSkill", "addBot"].contains(&method) {
        String::new()
    } else {
        object_id(arg(0))
    };
    Some((format!("{label}{detail}"), target))
}

/// Adds one event to the front of the team's log. `action` is a call's name or words of its own;
/// `target` is the object it was about, if any. The log keeps the newest [`EVENT_LIMIT`].
pub fn append_event(team: &mut Value, actor: &str, action: &str, target: Option<Value>) {
    let name = match actor {
        "owner" => "Owner".to_owned(),
        "system" => "Botkins".to_owned(),
        _ => {
            let members = D::of(team).g("members");
            let found = members.list().iter().find(|member| D::of(member).g("id").is_str(actor));
            let name = D(found).g("name");
            if name.nullish() { "Member".to_owned() } else { name.0.map_or_else(String::new, js::string) }
        }
    };
    let mut event = Map::new();
    event.insert("id".into(), uuid().into());
    event.insert("at".into(), now_ms().into());
    event.insert("actor".into(), actor.into());
    event.insert("name".into(), name.into());
    event.insert("action".into(), label_of(action).unwrap_or(action).into());
    event.insert("target".into(), target.unwrap_or_else(|| "".into()));
    let audit = D::of(team).g("audit").list();
    let mut log = vec![Value::Object(event)];
    log.extend(audit.iter().take(EVENT_LIMIT - 1).cloned());
    if let Some(fields) = team.as_object_mut() {
        fields.insert("audit".into(), Value::Array(log));
    }
}

/// A copy of the team's access decisions only: leaves out private preferences and invite material.
pub fn policy_state(team: &Value) -> Value {
    let team = D::of(team);
    let mut out = Map::new();
    put_defined(&mut out, "roles", team.g("roles"));
    put_defined(&mut out, "groups", team.g("groups"));
    let chats = team.g("chats");
    out.insert("chats".into(), if chats.nullish() { Value::Object(Map::new()) } else { chats.0.cloned().unwrap_or_default() });
    let members = team.g("members").list().iter().map(|member| {
        let member = D::of(member);
        let mut one = Map::new();
        for field in ["id", "name", "groupId"] {
            put_defined(&mut one, field, member.g(field));
        }
        Value::Object(one)
    });
    out.insert("members".into(), Value::Array(members.collect()));
    let spaces = team.g("spaces");
    let spaces = if spaces.nullish() { Vec::new() } else { spaces.entries().into_iter().map(|(id, space)| (id.clone(), space.clone())).collect() };
    let spaces = spaces.into_iter().map(|(id, space)| {
        let space = D::of(&space);
        let mut one = Map::new();
        for field in ["access", "grants", "teamCan"] {
            put_defined(&mut one, field, space.g(field));
        }
        (id, Value::Object(one))
    });
    out.insert("spaces".into(), Value::Object(object_from(spaces)));
    Value::Object(out)
}

/// `JSON.stringify(value)`, which is nothing for `undefined`.
fn written(value: D) -> Option<String> {
    value.0.map(js::stringify)
}

fn named(value: D) -> Option<Value> {
    value.0.cloned()
}

/// `a + " · " + b` where either may be any value.
fn joined(first: Option<Value>, second: D) -> String {
    format!("{} · {}", string_of(D(first.as_ref())), string_of(second))
}

/// Logs what changed between two access states (`policy_state` of the team before and after).
pub fn record_changes(team: &mut Value, before: &Value, next: &Value, actor: &str) {
    let (before, next) = (D::of(before), D::of(next));
    for (field, label) in [("roles", "role"), ("groups", "group"), ("members", "member")] {
        // A `Map` by id: a repeated id keeps its first place and its last item.
        let mut old: Vec<D> = Vec::new();
        for item in before.g(field).list() {
            let item = D::of(item);
            match old.iter().position(|one| strict_equals(one.g("id"), item.g("id"))) {
                Some(place) => old[place] = item,
                None => old.push(item),
            }
        }
        for item in next.g(field).list() {
            let item = D::of(item);
            let slot = old.iter().position(|one| strict_equals(one.g("id"), item.g("id")));
            let was = slot.map(|slot| old.remove(slot));
            if written(D(was.and_then(|was| was.0))) == written(item) {
                continue;
            }
            let mut detail: Option<Value> = named(item.g("name"));
            if field == "members" {
                let group = next.g("groups").list().iter().find(|group| D::of(group).g("id") == item.g("groupId"));
                detail = Some(joined(detail, D(group).g("name")).into());
            }
            if field == "groups" {
                let role = next.g("roles").list().iter().find(|role| D::of(role).g("id") == item.g("roleId"));
                detail = Some(joined(detail, D(role).g("name")).into());
            }
            if field == "roles"
                && let Some(was) = was
            {
                let mut changed: Vec<String> =
                    keys_of(item.g("perms")).into_iter().filter(|key| written(was.g("perms").g(key)) != written(item.g("perms").g(key))).collect();
                for key in ["bots", "projects", "pages", "workflows", "isolated"] {
                    if written(was.g(key)) != written(item.g(key)) && !changed.iter().any(|one| one == key) {
                        changed.push(key.to_owned());
                    }
                }
                if !changed.is_empty() {
                    detail = Some(format!("{} · {}", string_of(D(detail.as_ref())), changed.join(", ")).into());
                }
            }
            append_event(team, actor, &format!("{} {label}", if was.is_some() { "Changed" } else { "Added" }), detail);
        }
        for was in &old {
            append_event(team, actor, &format!("Removed {label}"), named(was.g("name")));
        }
    }
    let ids: Vec<String> = {
        let mut seen = HashSet::new();
        keys_of(before.g("chats")).into_iter().chain(keys_of(next.g("chats"))).filter(|id| seen.insert(id.clone())).collect()
    };
    for id in ids {
        let old = before.g("chats").g(&id);
        let now = next.g("chats").g(&id);
        let people = {
            let mut seen: Vec<&Value> = Vec::new();
            for person in old.list().iter().chain(now.list()) {
                if !seen.contains(&person) {
                    seen.push(person);
                }
            }
            seen
        };
        for person in people {
            if old.includes(person) == now.includes(person) {
                continue;
            }
            let found = next.g("members").list().iter().chain(before.g("members").list()).find(|member| D::of(member).g("id") == D::of(person));
            let name = D(found).g("name");
            let who = if !name.nullish() {
                string_of(name)
            } else if person.as_str() == Some("owner") {
                "Owner".to_owned()
            } else {
                "Member".to_owned()
            };
            let action = if now.includes(person) { "Invited to chat" } else { "Removed from chat" };
            append_event(team, actor, action, Some(format!("{who} · {}", object_id(D::of(&Value::from(id.as_str())))).into()));
        }
    }
    if written(before.g("spaces")) != written(next.g("spaces")) {
        append_event(team, actor, "Changed space sharing", None);
    }
}
