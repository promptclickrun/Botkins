//! Roles, groups and invite codes: what a team is made of, and the checks of what is saved.
//!
//! Follows mobile/link-host/team.mjs (the top of it and the checks that are not about one call).

use std::sync::LazyLock;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use bk_base::{
    Error, Map, Result, Value,
    js::{self, len},
    json::Json,
    refuse,
};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::dynamic::{D, find_id, unique};

/// The actions each scope has, narrowest first: the first one is what "can see" means.
pub const SCOPE_ACTIONS: &[(&str, &[&str])] = &[
    ("agents", &["view", "chat", "create", "manage", "delete"]),
    ("today", &["view", "use", "create", "manage", "delete"]),
    ("skills", &["read", "use", "create", "manage", "delete"]),
    ("mcp", &["view", "use", "create", "manage", "delete"]),
    ("plugins", &["view", "use", "install", "manage", "uninstall"]),
    ("settings", &["view", "manage"]),
    ("chats", &["view", "create", "invite", "control", "manage", "delete", "export", "upload", "voice"]),
    ("routines", &["view", "use", "create", "manage", "delete"]),
    ("workflows", &["view", "use", "approve", "create", "manage", "delete"]),
    ("projects", &["view", "contribute", "deleteTodo", "files"]),
    ("tasks", &["view", "create", "review"]),
    ("wiki", &["view", "manage"]),
];

/// The scopes that roles written before team-permissions-v2 do not have.
const EXTENDED: [&str; 6] = ["chats", "routines", "workflows", "projects", "tasks", "wiki"];

/// What an isolated role may do: collaborate in text, with no administration, provider, extension or automation access.
const ISOLATED_ACTIONS: &[(&str, &[&str])] = &[
    ("agents", &["view", "chat"]),
    ("chats", &["view", "create", "export", "control"]),
    ("projects", &["view", "files", "contribute", "deleteTodo"]),
    ("tasks", &["view", "create", "review"]),
    ("wiki", &["view", "manage"]),
    ("workflows", &["view"]),
];

/// The scopes, in order.
pub fn scopes() -> impl Iterator<Item = &'static str> {
    SCOPE_ACTIONS.iter().map(|(scope, _)| *scope)
}

/// The actions of a scope, or none for a scope that is not one.
pub fn actions_of(scope: &str) -> &'static [&'static str] {
    SCOPE_ACTIONS.iter().find(|(name, _)| *name == scope).map_or(&[], |(_, actions)| *actions)
}

fn strings(items: &[&str]) -> Value {
    Value::Array(items.iter().map(|item| Value::from(*item)).collect())
}

/// What a role from before a scope existed gets for it. Only repositories written before
/// team-permissions-v2 have missing scopes; an explicit `[]` always wins.
fn inherited(perms: D, scope: &str) -> Vec<&'static str> {
    match scope {
        "chats" => {
            if perms.g("agents").includes_str("chat") {
                actions_of("chats").to_vec()
            } else if perms.g("agents").includes_str("view") {
                vec!["view", "export"]
            } else {
                Vec::new()
            }
        }
        "routines" | "workflows" => {
            actions_of(scope).iter().copied().filter(|action| perms.g("today").includes_str(if *action == "approve" { "use" } else { action })).collect()
        }
        _ => Vec::new(),
    }
}

/// A role with every scope it should have: those a role from an older editor lacks come from
/// `previous`, else from what its other scopes imply. An isolated role keeps only isolated actions.
pub fn expanded_role(role: &Value, previous: Option<&Value>) -> Value {
    let role = D::of(role);
    let previous = D(previous);
    let mut perms = role.g("perms").obj().cloned().unwrap_or_default();
    for scope in EXTENDED {
        if perms.get(scope).is_none_or(Value::is_null) {
            let kept = match previous.g("perms").g(scope).0 {
                Some(value) if !value.is_null() => value.as_array().cloned().unwrap_or_default(),
                _ => inherited(D::of(&Value::Object(perms.clone())), scope).iter().map(|action| Value::from(*action)).collect(),
            };
            perms.insert(scope.to_owned(), Value::Array(kept));
        }
    }
    let mut next = role.obj().cloned().unwrap_or_default();
    next.insert("perms".into(), Value::Null);
    let projects = role.g("projects").0.filter(|value| !value.is_null()).or(previous.g("projects").0.filter(|value| !value.is_null()));
    next.insert("projects".into(), projects.cloned().unwrap_or_else(|| Value::Array(Vec::new())));
    // Absent fields come from an older editor. Only an explicit "all" widens a selection.
    for field in ["pages", "workflows", "isolated"] {
        if !next.contains_key(field)
            && let Some(value) = previous.g(field).0
        {
            next.insert(field.to_owned(), value.clone());
        }
    }
    if D(next.get("isolated")).truthy() {
        for scope in scopes() {
            let allowed = ISOLATED_ACTIONS.iter().find(|(name, _)| *name == scope).map(|(_, actions)| *actions);
            let kept: Vec<Value> = D(perms.get(scope))
                .list()
                .iter()
                .filter(|action| action.as_str().is_some_and(|action| allowed.is_some_and(|allowed| allowed.contains(&action))))
                .cloned()
                .collect();
            perms.insert(scope.to_owned(), Value::Array(kept));
        }
    }
    next.insert("perms".into(), Value::Object(perms));
    Value::Object(next)
}

/// The built-in roles: Guest, Collaborator and Admin.
pub fn builtin_roles() -> Vec<Value> {
    let initial = |id: &str, name: &str, perms: Vec<(&str, &[&str])>, bots: &str| {
        let mut role = Map::new();
        role.insert("id".into(), id.into());
        role.insert("name".into(), name.into());
        role.insert("perms".into(), Value::Object(perms.into_iter().map(|(scope, actions)| (scope.to_owned(), strings(actions))).collect()));
        role.insert("bots".into(), if bots == "all" { "all".into() } else { Value::Array(Vec::new()) });
        Value::Object(role)
    };
    let admin = SCOPE_ACTIONS.to_vec();
    [
        initial(
            "r_guest",
            "Guest",
            vec![
                ("agents", &["view", "chat"]),
                ("today", &["view"]),
                ("skills", &["read", "use"]),
                ("mcp", &["view", "use"]),
                ("plugins", &["view", "use"]),
                ("settings", &[]),
            ],
            "",
        ),
        initial(
            "r_collab",
            "Collaborator",
            vec![
                ("agents", &["view", "chat", "create", "manage"]),
                ("today", &["view", "use", "create", "manage"]),
                ("skills", &["read", "use", "create", "manage"]),
                ("mcp", &["view", "use"]),
                ("plugins", &["view", "use"]),
                ("settings", &[]),
            ],
            "all",
        ),
        initial("r_admin", "Admin", admin, "all"),
    ]
    .into_iter()
    .map(|role| {
        let perms = expanded_role(&role, None);
        let mut kept = role.as_object().cloned().unwrap_or_default();
        kept.insert("perms".into(), perms.get("perms").cloned().unwrap_or(Value::Null));
        Value::Object(kept)
    })
    .collect()
}

/// The group that every member is in until the owner moves them.
pub fn everyone_group() -> Value {
    bk_base::json!({ "id": "g_everyone", "name": "Everyone", "roleId": "r_guest" })
}

/// Preferences a member may change.
pub const MEMBER_PREFERENCE_FIELDS: [&str; 10] = [
    "appearance",
    "foldTools",
    "showThinking",
    "linkPreviews",
    "readAloud",
    "showRoutineChats",
    "chatDisplay",
    "carouselOrder",
    "chatChipOrder",
    "taskFilters",
];

/// Preference fields stored per member in `team.views[memberId]` rather than changing the owner's workspace.
pub const MEMBER_VIEW_PREFERENCE_FIELDS: [&str; 5] = ["showRoutineChats", "chatDisplay", "carouselOrder", "chatChipOrder", "taskFilters"];

/// A team with nobody on it yet.
pub fn default_team() -> Value {
    let roles: Vec<Value> = builtin_roles()
        .into_iter()
        .map(|role| {
            let perms: Map = scopes().map(|scope| (scope.to_owned(), role.at("perms").at(scope).clone())).collect();
            let mut out = Map::new();
            out.insert("id".into(), role.at("id").clone());
            out.insert("name".into(), role.at("name").clone());
            out.insert("perms".into(), Value::Object(perms));
            out.insert("bots".into(), role.at("bots").clone());
            Value::Object(out)
        })
        .collect();
    bk_base::json!({
        "name": "My team",
        "roles": roles,
        "groups": [everyone_group()],
        "members": [],
        "invites": [],
        "requests": [],
        "chats": {},
        "views": {},
        "spaces": {},
        "spaceCopies": [],
        "linkSharing": false,
    })
}

/// Whether a role's permissions have an action in a scope.
pub fn has_action(perms: &Value, scope: &str, action: &str) -> bool {
    let perms = D::of(perms);
    match perms.g(scope).0.filter(|value| !value.is_null()) {
        Some(value) => value.as_array().is_some_and(|actions| actions.iter().any(|item| item.as_str() == Some(action))),
        None => inherited(perms, scope).contains(&action),
    }
}

/// The same permissions on a `D`, which may be missing.
pub(crate) fn allows(perms: D, scope: &str, action: &str) -> bool {
    has_action(perms.0.unwrap_or(&Value::Null), scope, action)
}

/// The create permissions that apply on the link and on the workspace that installs the bundle.
pub fn bundle_create_refusal(perms: &Value, bundle: Option<&Value>) -> &'static str {
    let bundle = D(bundle);
    if bundle.g("skills").has_len() && !has_action(perms, "skills", "create") {
        return "Your team role cannot create bundled skills.";
    }
    if bundle.g("routines").has_len() && !has_action(perms, "routines", "create") {
        return "Your team role cannot create bundled routines.";
    }
    ""
}

fn name_of(value: D, field: &str, limit: usize) -> Result<String> {
    let text = value.str().map_or("", js::trim);
    if text.is_empty() || len(text) > limit || text.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}') {
        refuse!("Give the {field} a name of up to {limit} characters.");
    }
    Ok(text.to_owned())
}

static ROLE_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^r_[0-9A-HJKMNP-TV-Z]{10}$").expect("a fixed pattern"));
static GROUP_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^g_[A-Za-z0-9_-]{1,45}$").expect("a fixed pattern"));

fn id_of(value: D, field: &str) -> Result<String> {
    let id = value.str().map_or("", js::trim);
    let (fixed, shape): (&[&str], &Regex) = if field == "role" { (&["r_guest", "r_collab", "r_admin"], &ROLE_ID) } else { (&["g_everyone"], &GROUP_ID) };
    if !fixed.contains(&id) && !shape.is_match(id) {
        refuse!("That {field} is no longer available.");
    }
    Ok(id.to_owned())
}

fn id_list(value: D, max: usize, limit: usize) -> bool {
    value.arr().is_some_and(|items| items.len() <= max && items.iter().all(|item| item.as_str().is_some_and(|text| !text.is_empty() && len(text) <= limit)))
}

/// One role after its permissions and bot list have been checked. Non-view actions imply their first action.
pub fn clean_role(role: &Value) -> Result<Value> {
    let role = D::of(role);
    if role.obj().is_none() {
        refuse!("That role can't be saved.");
    }
    let id = id_of(role.g("id"), "role")?;
    let name = name_of(role.g("name"), "role", 40)?;
    let unknown = "That role has a permission Botkins doesn't know.";
    let Some(given) = role.g("perms").obj().filter(|_| role.g("perms").truthy()) else {
        return Err(Error::new(unknown));
    };
    if given.keys().any(|scope| !SCOPE_ACTIONS.iter().any(|(name, _)| name == scope)) {
        return Err(Error::new(unknown));
    }
    let mut perms = Map::new();
    for (scope, actions) in SCOPE_ACTIONS {
        if EXTENDED.contains(scope) && !given.contains_key(*scope) {
            continue;
        }
        let Some(values) =
            D(given.get(*scope)).arr().filter(|values| values.iter().all(|action| action.as_str().is_some_and(|action| actions.contains(&action))))
        else {
            return Err(Error::new(unknown));
        };
        let mut kept: Vec<&str> = Vec::new();
        for action in values.iter().filter_map(Value::as_str) {
            if !kept.contains(&action) {
                kept.push(action);
            }
        }
        let first = actions[0];
        if kept.iter().any(|action| *action != first) && !kept.contains(&first) {
            kept.insert(0, first);
        }
        perms.insert((*scope).to_owned(), strings(&actions.iter().copied().filter(|action| kept.contains(action)).collect::<Vec<_>>()));
    }
    if !role.g("bots").is_str("all") && !id_list(role.g("bots"), 200, 200) {
        refuse!("Choose which bots this role can see.");
    }
    if role.g("projects").defined() && !id_list(role.g("projects"), 200, 200) {
        refuse!("Choose which projects this role can see.");
    }
    let mut limits = Map::new();
    for field in ["pages", "workflows"] {
        let list = role.g(field);
        if !list.defined() {
            continue;
        }
        if list.is_str("all") {
            limits.insert(field.to_owned(), "all".into());
            continue;
        }
        let ok = list.arr().is_some_and(|items| {
            items.len() <= 500
                && items
                    .iter()
                    .all(|item| item.as_str().is_some_and(|text| !js::trim(text).is_empty() && len(text) <= 512 && !text.chars().any(|c| c <= '\u{1f}')))
        });
        if !ok {
            refuse!("Choose which {field} this role can see.");
        }
        limits.insert(field.to_owned(), Value::Array(unique(list.list())));
    }
    if role.g("isolated").defined() {
        let Some(isolated) = role.g("isolated").0.and_then(Value::as_bool) else {
            refuse!("Choose a valid runtime.");
        };
        limits.insert("isolated".into(), isolated.into());
    }
    let mut out = Map::new();
    out.insert("id".into(), id.into());
    out.insert("name".into(), name.into());
    out.insert("perms".into(), Value::Object(perms));
    out.extend(limits);
    if role.g("projects").defined() {
        out.insert("projects".into(), Value::Array(unique(role.g("projects").list())));
    }
    out.insert("bots".into(), if role.g("bots").is_str("all") { "all".into() } else { Value::Array(unique(role.g("bots").list())) });
    Ok(Value::Object(out))
}

/// One group after its name and role have been checked.
pub fn clean_group(group: &Value) -> Result<Value> {
    let group = D::of(group);
    if group.obj().is_none() {
        refuse!("That group can't be saved.");
    }
    let id = id_of(group.g("id"), "group")?;
    let name = name_of(group.g("name"), "group", 40)?;
    let role_id = id_of(group.g("roleId"), "role")?;
    Ok(bk_base::json!({ "id": id, "name": name, "roleId": role_id }))
}

/// Invite codes accept the familiar Crockford aliases and ignore spaces and dashes.
pub fn normalize_code(value: Option<&Value>) -> String {
    let text = match value {
        None | Some(Value::Null) => String::new(),
        Some(value) => js::string(value),
    };
    text.to_uppercase()
        .chars()
        .filter_map(|c| match c {
            'I' | 'L' => Some('1'),
            'O' => Some('0'),
            '-' => None,
            c if js::is_space(c) => None,
            c => Some(c),
        })
        .collect()
}

/// A ten-character invite code as people read it.
pub fn format_code(value: Option<&Value>) -> String {
    let code = normalize_code(value);
    if len(&code) == 10 {
        return format!("{}-{}", js::slice(&code, 0, 5), js::slice(&code, 5, 10));
    }
    let units: Vec<u16> = code.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(units.len() + units.len() / 4);
    for (index, unit) in units.iter().enumerate() {
        out.push(*unit);
        if index % 4 == 3 && index + 1 < units.len() {
            out.push(u16::from(b'-'));
        }
    }
    String::from_utf16_lossy(&out)
}

const CROCKFORD: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/// A new ten-character invite code.
pub fn new_invite_code() -> String {
    bk_base::random_bytes::<10>().iter().map(|byte| CROCKFORD[usize::from(byte & 31)] as char).collect()
}

/// The key under which an invite code is found, which is not the code itself.
pub fn invite_lookup(code: Option<&Value>) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(format!("botkins-invite-v1:{}", normalize_code(code))))
}

/// The web address that opens an invite.
pub fn invite_link(code: Option<&Value>, server_key: &str, relay_base: &str) -> String {
    let origin = url::Url::parse(relay_base).map_or_else(|_| "https://relay.botkins.app".to_owned(), |parsed| parsed.origin().ascii_serialization());
    format!("{origin}/join#c={}&k={}", js::encode_component(&normalize_code(code)), js::encode_component(server_key))
}

/// The relay an invite names when none is given.
pub const DEFAULT_RELAY: &str = "https://relay.botkins.app";

/// A device grant never gives a member access beyond their normal interactive chats.
/// Check the individual bot with `visible` and the member’s enrollment switch separately.
pub fn can_use_private_device(role: &Value) -> bool {
    let perms = role.at("perms");
    !role.yes("isolated") && has_action(perms, "agents", "view") && has_action(perms, "agents", "chat") && has_action(perms, "chats", "view")
}

/// Whether a role sees a bot.
pub fn visible(role: &Value, bot_id: &Value) -> bool {
    visible_d(D::of(role), D::of(bot_id))
}

pub(crate) fn visible_d(role: D, bot_id: D) -> bool {
    let bots = role.g("bots");
    bots.is_str("all") || bots.arr().is_some_and(|bots| bot_id.0.is_some_and(|id| bots.contains(id)))
}

/// A member's role, by their id and the group named on the principal.
pub(crate) fn role_for<'a>(principal: D, team: D<'a>) -> Option<&'a Value> {
    if !principal.g("kind").is_str("member") {
        return None;
    }
    let member = find_id(team.g("members"), principal.g("memberId"));
    let group_id = D(member).g("groupId");
    let group_id = if group_id.nullish() { principal.g("groupId") } else { group_id };
    let group = find_id(team.g("groups"), group_id);
    let role_id = D(group).g("roleId");
    find_id(team.g("roles"), role_id)
}

/// A member's role, by their id.
pub fn role_of_member<'a>(team: &'a Value, member_id: &str) -> Option<&'a Value> {
    let principal = bk_base::json!({ "kind": "member", "memberId": member_id });
    role_for(D::of(&principal), D::of(team))
}

/// Only the owner may enable enrollment, one active member at a time. No role implies it.
pub fn can_enroll_devices(team: &Value, member_id: &str) -> bool {
    !member_id.is_empty()
        && bk_base::json::by_id(team.list("members"), member_id).is_some_and(|member| member.yes("canEnrollDevices"))
        && role_of_member(team, member_id).is_some()
}

/// The limits a role puts on pages, workflows and runtime.
pub fn role_limits(role: Option<&Value>) -> Map {
    let mut out = Map::new();
    for key in ["pages", "workflows", "isolated"] {
        if let Some(value) = D(role).g(key).0 {
            out.insert(key.to_owned(), value.clone());
        }
    }
    out
}

/// Whether a role may see a project.
pub fn project_allowed(role: Option<&Value>, id: Option<&Value>) -> bool {
    let role = D(role);
    allows(role.g("perms"), "projects", "view") && role.g("projects").arr().is_some_and(|projects| id.is_some_and(|id| projects.contains(id)))
}

/// Whether a role may see a wiki page.
pub fn page_allowed(role: Option<&Value>, path: Option<&str>) -> bool {
    let role = D(role);
    if !allows(role.g("perms"), "wiki", "view") {
        return false;
    }
    match role.g("pages").arr() {
        None => true,
        Some(pages) => path.is_some_and(|path| path != "index.md" && path != "log.md" && pages.iter().any(|page| page.as_str() == Some(path))),
    }
}
