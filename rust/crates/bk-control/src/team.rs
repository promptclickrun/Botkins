//! The team (`team.*` of `control-team.mjs`): roles, groups, members, invites and requests to join.
//!
//! The team is kept by the phone link (`bk-team` has its rules). Each call finds a role, a group, a
//! member, an invite or a request by the name or id a person typed, and hands the work to the app's
//! call, which checks what it is given. The rules that are here:
//!  - An invite's code is made to be handed on, and it is like a secret. `team.invite` answers with
//!    the code and the link once. No read has the code or the link of an invite that exists.
//!  - A switch that gives people more room, and a change that cannot be taken back, needs the mark
//!    `agreed: true`. The command shows the change first and asks.
//!  - What a person wrote (a member's name, a request's name) is data: it is never in the log.

use bk_base::{Json, Map, Result, Value, js, json, time};
use bk_state::Docs;
use bk_team::roles::{SCOPE_ACTIONS, actions_of, builtin_roles, clean_role, expanded_role, format_code, new_invite_code, role_limits, scopes};

use crate::{
    api::{Api, Req, bad, coded, text, truth},
    lookup::{bot, name_of, pick},
};

fn needs_yes(what: &str, command: &str) -> bk_base::Error {
    coded("NEEDS_YES", format!("{what} needs a yes. Show it to the person, and give `agreed: true` (on the command line, `{command} --yes`)."))
}

fn agreed(options: &Value) -> bool {
    options.is_object() && options.at("agreed") == &json!(true)
}

fn same_name(a: &str, b: &str) -> bool {
    js::trim(a).to_lowercase() == js::trim(b).to_lowercase()
}

/// The list of a team's collection.
fn list<'a>(team: &'a Value, key: &str) -> &'a [Value] {
    team.at(key).as_array().map_or(&[], Vec::as_slice)
}

fn iso(value: &Value) -> Value {
    crate::api::when(value)
}

/// `new Date(time).toISOString()`.
fn iso_now(value: &Value) -> Value {
    let at = js::to_number(value);
    if at.is_finite() { json!(time::iso(at as i64)) } else { Value::Null }
}

/// Every right as "<scope>.<action>".
fn rights_of(role: Option<&Value>) -> Vec<String> {
    let mut out = Vec::new();
    for scope in scopes() {
        for action in role.map_or(&[][..], |role| role.at("perms").at(scope).as_array().map_or(&[][..], Vec::as_slice)) {
            out.push(format!("{scope}.{}", js::string(action)));
        }
    }
    out
}

/// Whether a role's bot list lets a person see more bots than another list does.
fn bots_widen(before: &Value, after: &Value) -> bool {
    if after == &json!("all") {
        return before != &json!("all");
    }
    if before == &json!("all") {
        return false;
    }
    let had = before.as_array().map_or(&[][..], Vec::as_slice);
    after.as_array().is_some_and(|ids| ids.iter().any(|id| !had.contains(id)))
}

/// What a change from one role to another adds and takes away, and whether it gives more room.
/// `before` is none for no role (nothing is held).
fn compare(before: Option<&Value>, after: &Value) -> Map {
    let was = rights_of(before);
    let now = rights_of(Some(after));
    let added: Vec<&String> = now.iter().filter(|right| !was.contains(right)).collect();
    let removed: Vec<&String> = was.iter().filter(|right| !now.contains(right)).collect();
    let bots_before = before.map_or(json!([]), |role| role.at("bots").clone());
    let bots_more = bots_widen(&bots_before, after.at("bots"));
    let projects_before = before.map_or(json!([]), |role| if role.at("projects").is_null() { json!([]) } else { role.at("projects").clone() });
    let projects_after = if after.at("projects").is_null() { json!([]) } else { after.at("projects").clone() };
    let had_projects = projects_before.as_array().map_or(&[][..], Vec::as_slice);
    let projects_more = projects_after.as_array().is_some_and(|ids| ids.iter().any(|id| !had_projects.contains(id)));
    let limits_more = before.is_some_and(|before| {
        (truth(before.at("isolated")) && !truth(after.at("isolated")))
            || ["pages", "workflows"]
                .iter()
                .any(|key| before.at(key).as_array().is_some_and(|had| after.at(key).as_array().is_none_or(|now| now.iter().any(|id| !had.contains(id)))))
    });
    let mut out = Map::new();
    out.insert("added".into(), json!(added));
    out.insert("removed".into(), json!(removed));
    out.insert("projects".into(), json!({"before": projects_before, "after": projects_after}));
    out.insert("bots".into(), json!({"before": bots_before, "after": after.at("bots"), "widens": bots_more}));
    out.insert("widens".into(), json!(!added.is_empty() || bots_more || projects_more || limits_more));
    out
}

/// What a look at a change that has nothing to compare with says.
fn no_compare(target_bots: &Value) -> Map {
    let mut out = Map::new();
    out.insert("added".into(), json!([]));
    out.insert("removed".into(), json!([]));
    out.insert("bots".into(), json!({"before": [], "after": target_bots, "widens": false}));
    out.insert("widens".into(), json!(false));
    out
}

fn status(invite: &Value) -> &'static str {
    let now = bk_base::now_ms() as f64;
    if truth(invite.at("revoked")) {
        "revoked"
    } else if js::to_number(invite.at("expiresAt")) <= now {
        "expired"
    } else if js::to_number(invite.at("uses")) >= js::to_number(invite.at("maxUses")) {
        "used up"
    } else {
        "open"
    }
}

/// The team as the link keeps it (with the invites' codes and links: they stop here).
async fn raw(req: &Req) -> Result<Value> {
    let team = req.handler("team", vec![]).await?;
    if team.is_object() { Ok(team) } else { Err(coded("UNAVAILABLE", "The team is not available. Phone access is still opening, or is off.")) }
}

fn bot_name(req: &Req, id: &Value) -> Value {
    req.ws.read().bots().iter().find(|entry| Some(entry.id.as_str()) == id.as_str()).map_or(Value::Null, |entry| json!(entry.name))
}

fn project_name(req: &Req, id: &Value) -> Value {
    req.ws.read().docs(Docs::Projects).iter().find(|entry| entry.at("id") == id).map_or(Value::Null, |entry| entry.at("name").clone())
}

// ── The shapes that are answered ──

fn role_view(req: &Req, team: &Value, role: &Value) -> Value {
    let groups: Vec<&Value> = list(team, "groups").iter().filter(|group| group.at("roleId") == role.at("id")).collect();
    let mut rights = Map::new();
    for scope in scopes() {
        rights.insert(scope.to_owned(), json!(role.at("perms").at(scope).as_array().cloned().unwrap_or_default()));
    }
    let mut out = Map::new();
    out.insert("id".into(), role.at("id").clone());
    out.insert("name".into(), role.at("name").clone());
    out.insert("builtin".into(), json!(builtin_roles().iter().any(|builtin| builtin.at("id") == role.at("id"))));
    out.insert("rights".into(), Value::Object(rights));
    out.extend(role_limits(Some(role)));
    out.insert(
        "projects".into(),
        json!(
            role.at("projects").as_array().map_or(&[][..], Vec::as_slice).iter().map(|id| json!({"id": id, "name": project_name(req, id)})).collect::<Vec<_>>()
        ),
    );
    out.insert(
        "bots".into(),
        if role.at("bots") == &json!("all") {
            json!("all")
        } else {
            json!(role.at("bots").as_array().map_or(&[][..], Vec::as_slice).iter().map(|id| json!({"id": id, "name": bot_name(req, id)})).collect::<Vec<_>>())
        },
    );
    out.insert("groups".into(), json!(groups.iter().map(|group| json!({"id": group.at("id"), "name": group.at("name")})).collect::<Vec<_>>()));
    out.insert(
        "members".into(),
        json!(list(team, "members").iter().filter(|member| groups.iter().any(|group| group.at("id") == member.at("groupId"))).count()),
    );
    Value::Object(out)
}

fn role_name(team: &Value, role_id: &Value) -> Value {
    list(team, "roles").iter().find(|role| role.at("id") == role_id).map_or(Value::Null, |role| role.at("name").clone())
}

fn group_view(team: &Value, group: &Value) -> Value {
    json!({
        "id": group.at("id"),
        "name": group.at("name"),
        "roleId": group.at("roleId"),
        "role": role_name(team, group.at("roleId")),
        "members": list(team, "members").iter().filter(|member| member.at("groupId") == group.at("id")).count(),
        "invites": list(team, "invites").iter().filter(|invite| invite.at("groupId") == group.at("id") && status(invite) == "open").count(),
        "fixed": group.text("id") == Some("g_everyone"),
    })
}

fn group_of<'a>(team: &'a Value, id: &Value) -> Option<&'a Value> {
    list(team, "groups").iter().find(|group| group.at("id") == id)
}

fn member_view(team: &Value, member: &Value) -> Value {
    let group = group_of(team, member.at("groupId"));
    let devices: Vec<Value> = member
        .at("devices")
        .as_array()
        .map_or(&[][..], Vec::as_slice)
        .iter()
        .map(|device| json!({"id": device.at("id"), "name": device.at("name"), "kind": device.at("kind"), "platform": device.at("platform"), "connected": device.at("connected") == &json!(true)}))
        .collect();
    let mut shown = json!({
        "id": member.at("id"),
        "name": member.at("name"),
        "groupId": member.at("groupId"),
        "group": group.map_or(Value::Null, |group| group.at("name").clone()),
        "role": group.map_or(Value::Null, |group| role_name(team, group.at("roleId"))),
        "joinedAt": iso(member.at("joinedAt")),
        "devices": devices,
    });
    if member.yes("canEnrollDevices") {
        shown["canEnrollDevices"] = json!(true);
    }
    shown
}

/// An invite as it is listed: never its code or its link.
fn invite_view(team: &Value, invite: &Value) -> Value {
    let group = group_of(team, invite.at("groupId"));
    json!({
        "id": invite.at("id"),
        "groupId": invite.at("groupId"),
        "group": group.map_or(Value::Null, |group| group.at("name").clone()),
        "role": group.map_or(Value::Null, |group| role_name(team, group.at("roleId"))),
        "status": status(invite),
        "uses": invite.at("uses"),
        "maxUses": invite.at("maxUses"),
        "createdAt": iso_now(invite.at("createdAt")),
        "expiresAt": iso_now(invite.at("expiresAt")),
        "requests": list(team, "requests").iter().filter(|request| request.at("inviteId") == invite.at("id")).count(),
    })
}

fn request_view(team: &Value, request: &Value) -> Value {
    let invite = list(team, "invites").iter().find(|item| item.at("id") == request.at("inviteId"));
    let group = invite.and_then(|invite| group_of(team, invite.at("groupId")));
    let mut out = Map::new();
    out.insert("id".into(), request.at("id").clone());
    out.insert("name".into(), request.at("name").clone());
    if truth(request.at("person")) {
        out.insert("person".into(), request.at("person").clone());
    }
    out.insert("platform".into(), request.at("platform").clone());
    out.insert("kind".into(), request.at("kind").clone());
    out.insert("at".into(), iso_now(request.at("at")));
    out.insert("inviteId".into(), request.at("inviteId").clone());
    out.insert("groupId".into(), group.map_or(Value::Null, |group| group.at("id").clone()));
    out.insert("group".into(), group.map_or(Value::Null, |group| group.at("name").clone()));
    out.insert("role".into(), group.map_or(Value::Null, |group| role_name(team, group.at("roleId"))));
    Value::Object(out)
}

fn team_view(req: &Req, team: &Value) -> Value {
    json!({
        "name": team.at("name"),
        "audit": if team.at("audit").is_null() { json!([]) } else { team.at("audit").clone() },
        "roles": list(team, "roles").iter().map(|role| role_view(req, team, role)).collect::<Vec<_>>(),
        "groups": list(team, "groups").iter().map(|group| group_view(team, group)).collect::<Vec<_>>(),
        "members": list(team, "members").iter().map(|member| member_view(team, member)).collect::<Vec<_>>(),
        "invites": list(team, "invites").iter().map(|invite| invite_view(team, invite)).collect::<Vec<_>>(),
        "requests": list(team, "requests").iter().map(|request| request_view(team, request)).collect::<Vec<_>>(),
    })
}

// ── Finding things ──

fn find_in<'a>(team: &'a Value, key: &str, reference: &Value, what: &str, see: &str, exact: bool) -> Result<&'a Value> {
    pick(list(team, key), reference, what, see, &name_of, exact, 300)
}

fn role<'a>(team: &'a Value, reference: &Value, exact: bool) -> Result<&'a Value> {
    find_in(team, "roles", reference, "role", "botkins team roles list", exact)
}

fn group<'a>(team: &'a Value, reference: &Value, exact: bool) -> Result<&'a Value> {
    find_in(team, "groups", reference, "group", "botkins team groups list", exact)
}

fn member<'a>(team: &'a Value, reference: &Value, exact: bool) -> Result<&'a Value> {
    find_in(team, "members", reference, "member", "botkins team members list", exact)
}

fn invite<'a>(team: &'a Value, reference: &Value) -> Result<&'a Value> {
    pick(list(team, "invites"), reference, "invite", "botkins team invites list", &|_| String::new(), true, 300)
}

fn request<'a>(team: &'a Value, reference: &Value, exact: bool) -> Result<&'a Value> {
    find_in(team, "requests", reference, "request to join", "botkins team requests list", exact)
}

fn person<'a>(team: &'a Value, reference: &Value) -> Result<&'a Value> {
    find_in(team, "people", reference, "person", "botkins team members list", false)
}

fn role_of_group<'a>(team: &'a Value, group: &Value) -> Option<&'a Value> {
    list(team, "roles").iter().find(|item| item.at("id") == group.at("roleId"))
}

fn role_of_member<'a>(team: &'a Value, member: &Value) -> Option<&'a Value> {
    let group = group_of(team, member.at("groupId")).cloned().unwrap_or_else(|| json!({}));
    role_of_group(team, &group)
}

/// A chat by its id, or by its title (exactly, then the start of it).
fn chat(req: &Req, reference: &Value) -> Result<Value> {
    let chats: Vec<Value> = req.ws.read().chats().iter().map(|chat| chat.whole()).filter(|chat| !truth(chat.at("temporary"))).collect();
    let title = |entry: &Value| if entry.at("title").is_null() { String::new() } else { js::string(entry.at("title")) };
    Ok(pick(&chats, reference, "chat", "botkins chats list", &title, false, 300)?.clone())
}

fn name_taken(entries: &[Value], name: &str, except: Option<&Value>, what: &str) -> Result<()> {
    if entries.iter().any(|entry| Some(entry.at("id")) != except && same_name(&js::string(entry.at("name")), name)) {
        return Err(coded("EXISTS", format!("There is a {what} called {} already. Choose another name.", js::trim(name))));
    }
    Ok(())
}

// ── A role's rights ──

/// "<scope>.<action>", "<scope>.all" or "all", as a list of [scope, action].
fn parse_right(value: &Value) -> Result<Vec<(&'static str, &'static str)>> {
    let given = text(value, 80, "a right such as agents.chat")?.to_lowercase();
    if given == "all" {
        return Ok(SCOPE_ACTIONS.iter().flat_map(|(scope, actions)| actions.iter().map(move |action| (*scope, *action))).collect());
    }
    let mut parts = given.split('.');
    let (scope, action, more) = (parts.next().unwrap_or(""), parts.next().unwrap_or(""), parts.next().is_some());
    let Some(known) = scopes().find(|name| *name == scope).filter(|_| !action.is_empty() && !more) else {
        return Err(bad(format!(
            "{} is not a right. A right is <scope>.<action>, <scope>.all or all. The scopes are {}.",
            js::quoted(&given),
            scopes().collect::<Vec<_>>().join(", ")
        )));
    };
    if action == "all" {
        return Ok(actions_of(known).iter().map(|each| (known, *each)).collect());
    }
    match actions_of(known).iter().find(|name| name.to_lowercase() == action) {
        Some(canonical) => Ok(vec![(known, *canonical)]),
        None => Err(bad(format!("The scope {known} has the rights {}, not {}.", actions_of(known).join(", "), js::quoted(action)))),
    }
}

/// The role that a change makes, as the link will keep it (its own check cleans it). `base` is the
/// role as it is, or the role to start from, or none.
fn made(req: &Req, base: Option<&Value>, change: &Value, id: &str) -> Result<Value> {
    if !change.is_object() {
        return Err(bad("Give what the role has: a name and rights."));
    }
    let mut perms: Vec<(String, Vec<Value>)> = scopes()
        .map(|scope| (scope.to_owned(), base.map_or(&[][..], |base| base.at("perms").at(scope).as_array().map_or(&[][..], Vec::as_slice)).to_vec()))
        .collect();
    let slot = |perms: &mut Vec<(String, Vec<Value>)>, scope: &str| perms.iter().position(|(name, _)| name == scope);
    if change.has("perms") {
        let Some(given) = change.at("perms").as_object() else { return Err(bad("The rights are an object: each scope with a list of actions.")) };
        for (scope, actions) in given {
            let Some(at) = slot(&mut perms, scope) else {
                return Err(bad(format!("The scopes are {}, not {}.", scopes().collect::<Vec<_>>().join(", "), js::quoted(scope))));
            };
            let Some(actions) = actions.as_array() else {
                return Err(bad(format!("The rights of {scope} are a list of actions: {}.", actions_of(scope).join(", "))));
            };
            for action in actions {
                if !actions_of(scope).iter().any(|known| action.as_str() == Some(known)) {
                    return Err(bad(format!("The scope {scope} has the rights {}, not {}.", actions_of(scope).join(", "), js::stringify(action))));
                }
            }
            perms[at].1 = actions.clone();
        }
    }
    let listed = |value: &Value| -> Vec<Value> {
        match value {
            Value::Null if !change.has("allow") => Vec::new(),
            Value::Array(items) => items.clone(),
            other => vec![other.clone()],
        }
    };
    for right in listed(change.at("allow")) {
        for (scope, action) in parse_right(&right)? {
            let at = slot(&mut perms, scope).unwrap_or(0);
            if !perms[at].1.iter().any(|held| held.as_str() == Some(action)) {
                perms[at].1.push(json!(action));
            }
        }
    }
    for right in listed(change.at("deny")) {
        for (scope, action) in parse_right(&right)? {
            let at = slot(&mut perms, scope).unwrap_or(0);
            // The first right of a scope (view, read) comes with every other: taking it away takes the scope.
            perms[at].1 = if actions_of(scope).first() == Some(&action) {
                Vec::new()
            } else {
                perms[at].1.iter().filter(|held| held.as_str() != Some(action)).cloned().collect()
            };
        }
    }
    let mut bots = base.map_or(json!([]), |base| base.at("bots").clone());
    if change.has("bots") {
        bots = match change.at("bots") {
            Value::String(all) if all == "all" => json!("all"),
            Value::Array(refs) => {
                let mut ids: Vec<Value> = Vec::new();
                for reference in refs {
                    let found = bot(&req.ws, reference)?.at("id").clone();
                    if !ids.contains(&found) {
                        ids.push(found);
                    }
                }
                Value::Array(ids)
            }
            _ => return Err(bad("The bots are \"all\", or a list of bots.")),
        };
    }
    let mut projects = base.map_or(json!([]), |base| if base.at("projects").is_null() { json!([]) } else { base.at("projects").clone() });
    if change.has("projects") {
        let Some(refs) = change.at("projects").as_array() else { return Err(bad("Give a list of projects.")) };
        let known = req.ws.read().docs(Docs::Projects).to_vec();
        let mut ids = Vec::new();
        for reference in refs {
            ids.push(pick(&known, reference, "project", "botkins projects list", &name_of, true, 300)?.at("id").clone());
        }
        projects = Value::Array(ids);
    }
    let name = if change.has("name") { change.at("name").clone() } else { base.map_or(Value::Null, |base| base.at("name").clone()) };
    let mut input = Map::new();
    input.insert("id".into(), json!(id));
    input.insert("name".into(), name);
    input.insert("perms".into(), Value::Object(perms.into_iter().map(|(scope, actions)| (scope, Value::Array(actions))).collect()));
    input.insert("projects".into(), projects);
    if base.is_none() {
        input.insert("pages".into(), json!([]));
        input.insert("workflows".into(), json!([]));
    }
    input.extend(role_limits(Some(change)));
    input.insert("bots".into(), bots);
    let cleaned = clean_role(&Value::Object(input)).map_err(|error| bad(error.message()))?;
    Ok(expanded_role(&cleaned, base))
}

const FRESH: &str = "r_0000000000";

struct RolePlan {
    found: Option<Value>,
    from: Option<Value>,
    after: Value,
}

/// The role that a save would make, from the role to change (`reference`), or from a new start, with
/// the checks that need no change made.
fn role_plan(req: &Req, team: &Value, reference: &Value, change: &Value) -> Result<RolePlan> {
    let found = if reference.is_null() { None } else { Some(role(team, reference, false)?.clone()) };
    let from = if change.at("from").is_null() { None } else { Some(role(team, change.at("from"), false)?.clone()) };
    if found.is_some() && from.is_some() {
        return Err(bad("Change a role, or start a new one from another. Not both."));
    }
    if found.is_none() && !change.has("name") {
        return Err(bad("Give the new role a name."));
    }
    let after = made(req, found.as_ref().or(from.as_ref()), change, found.as_ref().map_or(FRESH, |found| found.text("id").unwrap_or(FRESH)))?;
    name_taken(list(team, "roles"), &js::string(after.at("name")), found.as_ref().map(|found| found.at("id")), "role")?;
    Ok(RolePlan { found, from, after })
}

/// What saving this role would do. `reference` is the role to change, or null for a new one.
fn role_look(req: &Req, team: &Value, reference: &Value, change: &Value) -> Result<Value> {
    let RolePlan { found, from, after } = role_plan(req, team, reference, change)?;
    let mut shown = role_view(req, team, &after).as_object().cloned().unwrap_or_default();
    shown.insert("id".into(), found.as_ref().map_or(Value::Null, |found| found.at("id").clone()));
    let mut out = Map::new();
    out.insert("isNew".into(), json!(found.is_none()));
    out.insert("before".into(), found.as_ref().map_or(Value::Null, |found| role_view(req, team, found)));
    out.insert("after".into(), Value::Object(shown));
    out.extend(compare(found.as_ref(), &after));
    if let Some(from) = from {
        out.insert("from".into(), json!({"id": from.at("id"), "name": from.at("name")}));
    }
    Ok(Value::Object(out))
}

fn fresh_id(taken: &[Value], prefix: &str) -> String {
    loop {
        let id = format!("{prefix}{}", new_invite_code());
        if !taken.iter().any(|entry| entry.text("id") == Some(id.as_str())) {
            return id;
        }
    }
}

// ── A group's role, and what a move gives ──

fn group_look(req: &Req, team: &Value, reference: &Value, change: &Value) -> Result<Map> {
    let _ = req;
    if !change.is_object() {
        return Err(bad("Give the group a name or a role."));
    }
    let found = if reference.is_null() { None } else { Some(group(team, reference, false)?) };
    let target = if change.has("role") { Some(role(team, change.at("role"), false)?) } else { found.and_then(|found| role_of_group(team, found)) };
    if found.is_none() && !change.has("name") {
        return Err(bad("Give the new group a name."));
    }
    let Some(target) = target else { return Err(bad("Give the new group a role (see `botkins team roles list`).")) };
    let name = if change.has("name") { change.at("name").clone() } else { found.map_or(Value::Null, |found| found.at("name").clone()) };
    let valid =
        name.as_str().filter(|name| !js::trim(name).is_empty() && js::len(js::trim(name)) <= 40 && !name.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'));
    let Some(name) = valid else { return Err(bad("Give the group a name of up to 40 characters.")) };
    name_taken(list(team, "groups"), name, found.map(|found| found.at("id")), "group")?;
    let was = found.and_then(|found| role_of_group(team, found));
    let (members, invites) = found.map_or((0, 0), |found| {
        (
            list(team, "members").iter().filter(|item| item.at("groupId") == found.at("id")).count(),
            list(team, "invites").iter().filter(|item| item.at("groupId") == found.at("id") && status(item) == "open").count(),
        )
    });
    let mut out = Map::new();
    out.insert("isNew".into(), json!(found.is_none()));
    out.insert("id".into(), found.map_or(Value::Null, |found| found.at("id").clone()));
    out.insert("name".into(), json!(js::trim(name)));
    out.insert("role".into(), json!({"id": target.at("id"), "name": target.at("name")}));
    out.insert("was".into(), was.map_or(Value::Null, |was| json!({"id": was.at("id"), "name": was.at("name")})));
    out.insert("members".into(), json!(members));
    out.insert("invites".into(), json!(invites));
    out.extend(match (found, was) {
        (Some(_), Some(was)) => compare(Some(was), target),
        _ => no_compare(target.at("bots")),
    });
    Ok(out)
}

fn remove_group_look(team: &Value, reference: &Value, move_to: &Value) -> Result<Map> {
    let found = group(team, reference, true)?;
    if truth(found.at("fixed")) || found.text("id") == Some("g_everyone") {
        return Err(bad("The group Everyone is always there. It cannot be removed."));
    }
    let members = list(team, "members").iter().filter(|item| item.at("groupId") == found.at("id")).count();
    let invites = list(team, "invites").iter().filter(|item| item.at("groupId") == found.at("id") && status(item) == "open").count();
    let requests = list(team, "requests")
        .iter()
        .filter(|item| {
            truth(item.at("inviteId"))
                && list(team, "invites").iter().find(|one| one.at("id") == item.at("inviteId")).is_some_and(|one| one.at("groupId") == found.at("id"))
        })
        .count();
    let target = if move_to.is_null() { None } else { Some(group(team, move_to, false)?) };
    if target.is_some_and(|target| target.at("id") == found.at("id")) {
        return Err(bad("Choose another group to move them to."));
    }
    let moves = members + invites + requests;
    let was = role_of_group(team, found);
    let to = target.and_then(|target| role_of_group(team, target));
    let mut out = Map::new();
    out.insert("id".into(), found.at("id").clone());
    out.insert("name".into(), found.at("name").clone());
    out.insert("members".into(), json!(members));
    out.insert("invites".into(), json!(invites));
    out.insert("requests".into(), json!(requests));
    out.insert("moves".into(), json!(moves));
    out.insert(
        "to".into(),
        target.map_or(
            Value::Null,
            |target| json!({"id": target.at("id"), "name": target.at("name"), "role": to.map_or(Value::Null, |to| to.at("name").clone())}),
        ),
    );
    out.extend(match (to, was) {
        (Some(to), Some(was)) => compare(Some(was), to),
        _ => no_compare(&json!([])),
    });
    Ok(out)
}

fn move_look(team: &Value, member_ref: &Value, group_ref: &Value) -> Result<Value> {
    let who = member(team, member_ref, false)?;
    let to = group(team, group_ref, false)?;
    let from = group_of(team, who.at("groupId"));
    let was = role_of_member(team, who);
    let now = role_of_group(team, to);
    let mut out = Map::new();
    out.insert("member".into(), json!({"id": who.at("id"), "name": who.at("name")}));
    out.insert(
        "from".into(),
        json!({"id": from.map_or(who.at("groupId").clone(), |from| from.at("id").clone()), "name": from.map_or(Value::Null, |from| from.at("name").clone()), "role": was.map_or(Value::Null, |was| was.at("name").clone())}),
    );
    out.insert("to".into(), json!({"id": to.at("id"), "name": to.at("name"), "role": now.map_or(Value::Null, |now| now.at("name").clone())}));
    out.extend(match (was, now) {
        (Some(was), Some(now)) => compare(Some(was), now),
        _ => no_compare(&json!([])),
    });
    out.insert("same".into(), json!(who.at("groupId") == to.at("id")));
    Ok(Value::Object(out))
}

/// What a member loses when removed: their devices, their place in chats.
async fn remove_member_look(req: &Req, team: &Value, reference: &Value) -> Result<Value> {
    let who = member(team, reference, true)?;
    let (mut invited, mut started) = (0, 0);
    let ids: Vec<String> = req.ws.read().chats().iter().map(|entry| entry.id.clone()).collect();
    for id in ids {
        let Ok(people) = req.handler("chatPeople", vec![json!(id)]).await else { continue };
        if people.at("createdBy") == who.at("id") {
            started += 1;
        } else if people.at("invited").as_array().is_some_and(|ids| ids.contains(who.at("id"))) {
            invited += 1;
        }
    }
    let full = member_view(team, who);
    Ok(
        json!({"member": {"id": who.at("id"), "name": who.at("name")}, "group": full.at("group"), "role": full.at("role"), "devices": full.at("devices"), "chatsInvited": invited, "chatsStarted": started}),
    )
}

fn approve_look(req: &Req, team: &Value, reference: &Value, group_ref: &Value) -> Result<Value> {
    let asked = request(team, reference, false)?;
    let full = request_view(team, asked);
    let chosen = if group_ref.is_null() { None } else { Some(group(team, group_ref, false)?) };
    let target = chosen.or_else(|| group_of(team, full.at("groupId")));
    let rights = target.and_then(|target| role_of_group(team, target));
    Ok(
        json!({"request": full, "group": target.map_or(Value::Null, |target| json!({"id": target.at("id"), "name": target.at("name")})), "role": rights.map_or(Value::Null, |rights| role_view(req, team, rights))}),
    )
}

fn people_of(team: &Value, found: &Value, held: &Value) -> Value {
    let name = |id: &Value| list(team, "people").iter().find(|item| item.at("id") == id).map_or(Value::Null, |item| item.at("name").clone());
    let starter = if held.at("createdBy").is_null() { json!("owner") } else { held.at("createdBy").clone() };
    let mut people = vec![json!({"id": starter, "name": name(&starter), "is": "starter"})];
    for id in held.at("invited").as_array().map_or(&[][..], Vec::as_slice).iter().filter(|id| **id != starter) {
        people.push(json!({"id": id, "name": name(id), "is": "invited"}));
    }
    json!({"chat": {"id": found.at("id"), "title": found.at("title")}, "people": people})
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.add("team.get", |req| async move { Ok(team_view(&req, &raw(&req).await?)) });
    api.add("team.rename", |req| async move {
        req.handler("renameTeam", vec![json!(text(req.arg(0), 200, "the team a name of up to 60 characters")?)]).await?;
        Ok(json!({"name": raw(&req).await?.at("name")}))
    });
    api.add("team.roles", |req| async move {
        let team = raw(&req).await?;
        Ok(json!(list(&team, "roles").iter().map(|entry| role_view(&req, &team, entry)).collect::<Vec<_>>()))
    });
    api.add("team.role", |req| async move {
        let team = raw(&req).await?;
        Ok(role_view(&req, &team, role(&team, req.arg(0), false)?))
    });
    // Saves a role: `ref` is the role to change, or null for a new one. A role that gets more rights or more bots needs `agreed: true`.
    api.add("team.saveRole", |req| async move {
        let team = raw(&req).await?;
        let plan = role_plan(&req, &team, req.arg(0), req.arg(1))?;
        let look = compare(plan.found.as_ref(), &plan.after);
        if truth(look.get("widens").unwrap_or(&Value::Null)) && !agreed(req.arg(2)) {
            let added: Vec<String> = look.get("added").and_then(Value::as_array).map(|rights| rights.iter().map(js::string).collect()).unwrap_or_default();
            let what = format!(
                "A role that has more rights or more bots gives its members more room. This one adds {}. It",
                if added.is_empty() { "bots".to_owned() } else { added.join(", ") }
            );
            return Err(needs_yes(&what, "botkins team roles save"));
        }
        let id = plan.found.as_ref().map_or_else(|| fresh_id(list(&team, "roles"), "r_"), |found| js::string(found.at("id")));
        let mut saved = plan.after.as_object().cloned().unwrap_or_default();
        saved.insert("id".into(), json!(id));
        req.handler("saveTeamRole", vec![Value::Object(saved.clone())]).await?;
        let now = raw(&req).await?;
        let mut answer = role_view(&req, &now, list(&now, "roles").iter().find(|item| item.text("id") == Some(id.as_str())).unwrap_or(&Value::Object(saved)))
            .as_object()
            .cloned()
            .unwrap_or_default();
        answer.insert("created".into(), json!(plan.found.is_none()));
        answer.insert("added".into(), look.get("added").cloned().unwrap_or(Value::Null));
        answer.insert("removed".into(), look.get("removed").cloned().unwrap_or(Value::Null));
        Ok(Value::Object(answer))
    });
    api.add("team.removeRole", |req| async move {
        let team = raw(&req).await?;
        let found = role(&team, req.arg(0), true)?;
        let shown = role_view(&req, &team, found);
        let groups = shown.at("groups").as_array().cloned().unwrap_or_default();
        if !groups.is_empty() {
            let names: Vec<String> = groups.iter().map(|item| js::string(item.at("name"))).collect();
            return Err(coded(
                "IN_USE",
                format!(
                    "Move every group off the role {} before you remove it: {} (`botkins team groups save`).",
                    js::string(found.at("name")),
                    names.join(", ")
                ),
            ));
        }
        if !agreed(req.arg(1)) {
            return Err(needs_yes(&format!("Removing the role {}, which cannot be undone,", js::string(found.at("name"))), "botkins team roles remove"));
        }
        req.handler("deleteTeamRole", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "id": found.at("id"), "name": found.at("name")}))
    });
    api.add("team.groups", |req| async move {
        let team = raw(&req).await?;
        Ok(json!(list(&team, "groups").iter().map(|entry| group_view(&team, entry)).collect::<Vec<_>>()))
    });
    // Saves a group: `ref` is the group to change, or null for a new one. A group that moves to a role with more rights needs `agreed: true`.
    api.add("team.saveGroup", |req| async move {
        let team = raw(&req).await?;
        let look = group_look(&req, &team, req.arg(0), req.arg(1))?;
        if truth(look.get("widens").unwrap_or(&Value::Null)) && !agreed(req.arg(2)) {
            let added: Vec<String> = look.get("added").and_then(Value::as_array).map(|rights| rights.iter().map(js::string).collect()).unwrap_or_default();
            let what = format!(
                "A group that moves to a role with more rights gives its members more room. This one adds {}. It",
                if added.is_empty() { "bots".to_owned() } else { added.join(", ") }
            );
            return Err(needs_yes(&what, "botkins team groups save"));
        }
        let id = if look.get("id").is_none_or(Value::is_null) { fresh_id(list(&team, "groups"), "g_") } else { js::string(&look["id"]) };
        req.handler("saveTeamGroup", vec![json!({"id": id, "name": look["name"], "roleId": look["role"]["id"]})]).await?;
        let now = raw(&req).await?;
        let mut answer = group_view(&now, list(&now, "groups").iter().find(|item| item.text("id") == Some(id.as_str())).unwrap_or(&Value::Null))
            .as_object()
            .cloned()
            .unwrap_or_default();
        answer.insert("created".into(), look["isNew"].clone());
        answer.insert("added".into(), look["added"].clone());
        answer.insert("removed".into(), look["removed"].clone());
        Ok(Value::Object(answer))
    });
    // A group goes. Its members, invites and requests move to the group `moveTo`, which they need when there are any.
    api.add("team.removeGroup", |req| async move {
        let team = raw(&req).await?;
        let look = remove_group_look(&team, req.arg(0), req.arg(1))?;
        let moves = look["moves"].as_u64().unwrap_or(0);
        let to = &look["to"];
        if moves > 0 && to.is_null() {
            return Err(bad(format!(
                "The group {} has {} member(s), {} open invite(s) and {} request(s). Choose a group to move them to.",
                js::string(&look["name"]),
                look["members"],
                look["invites"],
                look["requests"]
            )));
        }
        if moves > 0 && truth(&look["widens"]) && !agreed(req.arg(2)) {
            return Err(needs_yes(
                &format!("Moving them to {}, a role with more rights, gives them more room. It", js::string(&to["name"])),
                "botkins team groups remove",
            ));
        }
        req.handler("deleteTeamGroup", vec![look["id"].clone(), to.get("id").cloned().unwrap_or(Value::Null)]).await?;
        Ok(json!({"removed": look["id"], "id": look["id"], "name": look["name"], "moved": moves, "to": to}))
    });
    // Makes an invite for a group (the group Everyone when none is named). The answer has the invite's code and its link: the only place that does.
    api.add("team.invite", |req| async move {
        let options = req.options(0).clone();
        if !options.is_object() {
            return Err(bad("Give the group, the days and the uses, or nothing."));
        }
        let team = raw(&req).await?;
        let target = if options.at("group").is_null() { group_of(&team, &json!("g_everyone")).cloned() } else { Some(group(&team, options.at("group"), false)?.clone()) };
        let Some(target) = target else { return Err(coded("NOT_FOUND", "The group Everyone is not there. Name a group.")) };
        let days = if options.at("days").is_null() { json!(7) } else { options.at("days").clone() };
        let uses = if options.at("uses").is_null() { json!(1) } else { options.at("uses").clone() };
        if ![json!(1), json!(7), json!(30)].contains(&days) {
            return Err(bad("An invite lasts 1, 7 or 30 days."));
        }
        if ![json!(1), json!(5), json!(25)].contains(&uses) {
            return Err(bad("An invite can be used 1, 5 or 25 times."));
        }
        let made = req.handler("createTeamInvite", vec![json!({"groupId": target.at("id"), "days": days, "maxUses": uses})]).await?;
        // Without the relay a code cannot find this computer by itself: the link's address has to be reachable.
        let relay = req.handler("phoneLink", vec![]).await.is_ok_and(|link| link.at("relay").at("enabled") == &json!(true));
        let rights = role_of_group(&team, &target);
        Ok(json!({
            "id": made.at("id"), "groupId": target.at("id"), "group": target.at("name"), "role": rights.map_or(Value::Null, |rights| rights.at("name").clone()),
            "code": format_code(Some(made.at("code"))), "link": made.at("link"), "expiresAt": iso_now(made.at("expiresAt")), "maxUses": made.at("maxUses"), "relay": relay,
        }))
    });
    api.add("team.invites", |req| async move {
        let team = raw(&req).await?;
        Ok(json!(list(&team, "invites").iter().map(|entry| invite_view(&team, entry)).collect::<Vec<_>>()))
    });
    // The invite stops taking new requests. A request that was made with it still waits for the owner. Needs `agreed: true`.
    api.add("team.revokeInvite", |req| async move {
        let team = raw(&req).await?;
        let found = invite(&team, req.arg(0))?;
        let shown = invite_view(&team, found);
        if truth(found.at("revoked")) {
            return Err(bad("That invite is revoked already."));
        }
        if !agreed(req.arg(1)) {
            return Err(needs_yes("Revoking an invite, which cannot be undone,", "botkins team invites revoke"));
        }
        req.handler("revokeTeamInvite", vec![found.at("id").clone()]).await?;
        Ok(json!({"revoked": found.at("id"), "id": found.at("id"), "group": shown.at("group"), "requests": list(&team, "requests").iter().filter(|item| item.at("inviteId") == found.at("id")).count()}))
    });
    api.add("team.requests", |req| async move {
        let team = raw(&req).await?;
        Ok(json!(list(&team, "requests").iter().map(|entry| request_view(&team, entry)).collect::<Vec<_>>()))
    });
    // What a change would do, and nothing of it done: the command shows this before it asks.
    api.add("team.look", |req| async move {
        let team = raw(&req).await?;
        let (a, b) = (req.arg(1), req.arg(2));
        match req.arg(0).as_str().unwrap_or("") {
            "role" => role_look(&req, &team, a, b),
            "group" => Ok(Value::Object(group_look(&req, &team, a, b)?)),
            "removeGroup" => Ok(Value::Object(remove_group_look(&team, a, b)?)),
            "move" => move_look(&team, a, b),
            "enrollment" => Ok(member_view(&team, member(&team, a, true)?)),
            "removeMember" => remove_member_look(&req, &team, a).await,
            "approve" => approve_look(&req, &team, a, b),
            "removeRole" => Ok(role_view(&req, &team, role(&team, a, true)?)),
            "revokeInvite" => Ok(invite_view(&team, invite(&team, a)?)),
            "deny" => Ok(request_view(&team, request(&team, a, true)?)),
            _ => Err(bad("A look is one of role, group, removeGroup, move, enrollment, removeMember, approve, removeRole, revokeInvite or deny.")),
        }
    });
    // Takes a person into the team, in the invite's group or in `options.group`. Gives a new person access, so it needs `agreed: true`.
    api.add("team.approve", |req| async move {
        let team = raw(&req).await?;
        let options = req.object(1);
        let look = approve_look(&req, &team, req.arg(0), options.at("group"))?;
        if !agreed(&options) {
            let named = look.at("group").text("name").unwrap_or("of its invite").to_owned();
            return Err(needs_yes(&format!("Approving a request lets this person into the team, with the rights of the group {named}. It"), "botkins team requests approve"));
        }
        let before: Vec<Value> = list(&team, "members").iter().map(|item| item.at("id").clone()).collect();
        req.handler("approveTeamRequest", vec![look.at("request").at("id").clone(), look.at("group").at("id").clone()]).await?;
        let now = raw(&req).await?;
        let joined = list(&now, "members").iter().find(|item| !before.contains(item.at("id")));
        Ok(json!({"request": look.at("request").at("id"), "id": look.at("request").at("id"), "member": joined.map_or(Value::Null, |joined| member_view(&now, joined))}))
    });
    api.add("team.deny", |req| async move {
        let team = raw(&req).await?;
        let asked = request(&team, req.arg(0), true)?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes("Denying a request", "botkins team requests deny"));
        }
        req.handler("denyTeamRequest", vec![asked.at("id").clone()]).await?;
        Ok(json!({"denied": asked.at("id"), "id": asked.at("id")}))
    });
    api.add("team.members", |req| async move {
        let team = raw(&req).await?;
        Ok(json!(list(&team, "members").iter().map(|entry| member_view(&team, entry)).collect::<Vec<_>>()))
    });
    api.add("team.setDeviceEnrollment", |req| async move {
        if !agreed(req.arg(2)) {
            return Err(needs_yes("Changing device enrollment", "botkins team members enrollment"));
        }
        let Some(allow) = req.arg(1).as_bool() else { return Err(bad("Choose on or off.")) };
        let team = req.handler("link.team.setDeviceEnrollment", vec![req.arg(0).clone(), json!(allow)]).await?;
        Ok(json!({"id": req.arg(0), "name": member(&team, req.arg(0), true)?.at("name"), "canEnrollDevices": allow}))
    });
    // Puts a member in another group. A group with a role that has more rights needs `agreed: true`.
    api.add("team.moveMember", |req| async move {
        let team = raw(&req).await?;
        let look = move_look(&team, req.arg(0), req.arg(1))?;
        if truth(look.at("widens")) && !agreed(req.arg(2)) {
            let added: Vec<String> = look.at("added").as_array().map(|rights| rights.iter().map(js::string).collect()).unwrap_or_default();
            let what = format!(
                "A move to a role with more rights gives this member more room. This one adds {}. It",
                if added.is_empty() { "bots".to_owned() } else { added.join(", ") }
            );
            return Err(needs_yes(&what, "botkins team members move"));
        }
        req.handler("moveTeamMember", vec![look.at("member").at("id").clone(), look.at("to").at("id").clone()]).await?;
        let now = raw(&req).await?;
        let mut answer = member_view(&now, list(&now, "members").iter().find(|item| item.at("id") == look.at("member").at("id")).unwrap_or(&Value::Null))
            .as_object()
            .cloned()
            .unwrap_or_default();
        answer.insert("added".into(), look.at("added").clone());
        answer.insert("removed".into(), look.at("removed").clone());
        Ok(Value::Object(answer))
    });
    // Gives a member another name, up to 60 characters. It changes nothing a member may do, so it needs no yes.
    api.add("team.renameMember", |req| async move {
        let team = raw(&req).await?;
        let who = member(&team, req.arg(0), false)?.clone();
        req.handler("renameTeamMember", vec![who.at("id").clone(), json!(text(req.arg(1), 200, "the member a name of up to 60 characters")?)]).await?;
        let now = raw(&req).await?;
        let mut answer = member_view(&now, list(&now, "members").iter().find(|item| item.at("id") == who.at("id")).unwrap_or(&Value::Null))
            .as_object()
            .cloned()
            .unwrap_or_default();
        answer.insert("previous".into(), who.at("name").clone());
        Ok(Value::Object(answer))
    });
    // The member leaves the team: their devices go and their sessions end at once. Needs `agreed: true`.
    api.add("team.removeMember", |req| async move {
        let team = raw(&req).await?;
        let look = remove_member_look(&req, &team, req.arg(0)).await?;
        if !agreed(req.arg(1)) {
            return Err(needs_yes("Removing a member, which ends their devices' sessions at once and cannot be undone,", "botkins team members remove"));
        }
        req.handler("removeTeamMember", vec![look.at("member").at("id").clone()]).await?;
        Ok(json!({
            "removed": look.at("member").at("id"), "id": look.at("member").at("id"), "name": look.at("member").at("name"),
            "devices": look.at("devices").as_array().map_or(0, Vec::len), "chatsInvited": look.at("chatsInvited"), "chatsStarted": look.at("chatsStarted"),
        }))
    });
    // Sets the owner's picture (a data URL the link checks) or clears it with null. Answers whether one is set, never the picture.
    api.add("profile.picture", |req| async move {
        let image = req.arg(0);
        if !image.is_null() && !image.is_string() {
            return Err(bad("Give a picture, or nothing to clear it."));
        }
        let answer = req.handler("setMyAvatar", vec![image.clone()]).await?;
        Ok(json!({"set": truth(answer.at("avatar"))}))
    });
    api.add("team.chatPeople", |req| async move {
        let team = raw(&req).await?;
        let found = chat(&req, req.arg(0))?;
        let held = req.handler("chatPeople", vec![found.at("id").clone()]).await?;
        Ok(people_of(&team, &found, &held))
    });
    // Invites a person into a chat. The chat becomes visible to one more person, so it needs `agreed: true`.
    api.add("team.inviteToChat", |req| async move {
        let team = raw(&req).await?;
        let found = chat(&req, req.arg(0))?;
        let target = person(&team, req.arg(1))?;
        if !agreed(req.arg(2)) {
            return Err(needs_yes(
                "Inviting a person into a chat makes the chat visible to one more person, who then sees all of it. It",
                "botkins team chat invite",
            ));
        }
        req.handler("inviteToChat", vec![found.at("id").clone(), target.at("id").clone()]).await?;
        let held = req.handler("chatPeople", vec![found.at("id").clone()]).await?;
        let mut answer = people_of(&team, &found, &held).as_object().cloned().unwrap_or_default();
        answer.insert("person".into(), json!({"id": target.at("id"), "name": target.at("name")}));
        Ok(Value::Object(answer))
    });
    api.add("team.removeFromChat", |req| async move {
        let team = raw(&req).await?;
        let found = chat(&req, req.arg(0))?;
        let target = person(&team, req.arg(1))?;
        req.handler("removeFromChat", vec![found.at("id").clone(), target.at("id").clone()]).await?;
        let held = req.handler("chatPeople", vec![found.at("id").clone()]).await?;
        let mut answer = people_of(&team, &found, &held).as_object().cloned().unwrap_or_default();
        answer.insert("person".into(), json!({"id": target.at("id"), "name": target.at("name")}));
        Ok(Value::Object(answer))
    });
}
