//! The commands of `desktop/cli/commands/team.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, read_all},
    jsv::{self, field, get, items, safe, show, yes},
    output::{CliError, Exit, Result, ago_now, pad_end, table, usage},
    shared::{read_text, shell_word},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/team.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("team", Node::group("The team: the people who use this computer's Botkins, and what each may do", vec![
                ("audit", Node::leaf("List the last 500 team events, newest first", "botkins team audit", team_audit)),
                ("show", Node::leaf("Show the team: its name, roles, groups, members, open invites and requests", "botkins team show", team_show)
                    .details("An invite's code is not shown here. The command that makes an invite prints it once.")),
                ("rename", Node::leaf("Give the team another name", "botkins team rename <name>", team_rename)
                    .details("The name is up to 60 characters. People who ask to join see it.")
                    .arguments(json!([{"name":"name","required":true,"many":true}]))),
                ("roles", Node::group("Roles: which rights a group's members have, and which bots they see", vec![
                    ("list", Node::leaf("List the roles, or show one role's rights", "botkins team roles list [<role>]", team_roles_list)
                        .arguments(json!([{"name":"role","required":false}]))),
                    ("save", Node::leaf("Make a role, or change one: its name, its rights and its bots", "botkins team roles save [<role>] [--name <text>] [--from <role>] [--allow <right>…] [--deny <right>…] [--all-bots] [--bot <bot>…] [--no-bots] [--project <project>…] [--no-projects] [--page <path>… | --all-pages | --no-pages] [--workflow <id>… | --all-workflows | --no-workflows] [--isolated | --standard] [--file <path>] [--yes]", team_roles_save)
                        .options(vec![Opt::text("name", "text", "The role's name (40 characters at most). A new role needs one"), Opt::text("from", "role", "A new role starts with the rights and bots of this role"), Opt::many("allow", "right", "Give a right: <scope>.<action>, <scope>.all or all"), Opt::many("deny", "right", "Take a right away. The first right of a scope takes the whole scope"), Opt::flag("all-bots", "Members see every bot"), Opt::many("bot", "bot", "Members see only these bots (name or id). Give it more than once for more bots"), Opt::many("project", "project", "Share selected projects by full name or id. Repeat for more projects"), Opt::flag("isolated", "Use isolated text chats in Docker and remove incompatible permissions"), Opt::flag("standard", "Use the standard host runtime"), Opt::many("page", "path", "Share a wiki page by exact path. Repeat for more pages"), Opt::many("workflow", "id", "Share a workflow by ID. Repeat for more workflows"), Opt::flag("all-pages", "Share all wiki pages"), Opt::flag("no-pages", "Share no wiki pages"), Opt::flag("all-workflows", "Share all eligible workflows"), Opt::flag("no-workflows", "Share no workflows"), Opt::flag("no-projects", "Clear the selected projects"), Opt::flag("no-bots", "Members see no bot"), Opt::text("file", "path", "The change as JSON: { name?, from?, perms?, allow?, deny?, bots?, projects? } (\"-\" reads standard input)"), Opt::flag("yes", "Do not ask first")])
                        .details("With a role named, the command changes it: it starts from the rights the role has. Without one, it makes a new role from nothing, or from --from. The rights are agents (view, chat, create, manage, delete); today (view, use, create, manage, delete); skills (read, use, create, manage, delete); mcp (view, use, create, manage, delete); plugins (view, use, install, manage, uninstall); settings (view, manage); chats (view, create, invite, control, manage, delete, export, upload, voice); routines (view, use, create, manage, delete); workflows (view, use, approve, create, manage, delete); projects (view, contribute, deleteTodo, files); tasks (view, create, review); wiki (view, manage). Name one as <scope>.<action>, for example agents.chat. <scope>.all gives every right of a scope, and all gives every right. --file takes a JSON object: perms is { scope: [actions] } and replaces each scope it names; allow and deny are lists of rights; bots is \"all\" or a list of bots. Flags are added to what the file says. The command shows the role as it will be, and what changes against the role as it is, on standard error. A role that gets more rights or more bots, and a new role that has any, gives its members more room: that asks, and with no terminal it needs --yes. A change that only takes away asks nothing.")),
                    ("remove", Node::leaf("Remove a role", "botkins team roles remove <role> [--yes]", team_roles_remove)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("A role that a group has cannot be removed: move the groups off it first (`botkins team groups save`). Removing a role cannot be undone; you can make it again. It takes a whole name or an id, not the start of one. It asks first; with no terminal it needs --yes.")),
                ])
                    .details("The rights are agents (view, chat, create, manage, delete); today (view, use, create, manage, delete); skills (read, use, create, manage, delete); mcp (view, use, create, manage, delete); plugins (view, use, install, manage, uninstall); settings (view, manage); chats (view, create, invite, control, manage, delete, export, upload, voice); routines (view, use, create, manage, delete); workflows (view, use, approve, create, manage, delete); projects (view, contribute, deleteTodo, files); tasks (view, create, review); wiki (view, manage). Each right except the first of its scope needs the first, so the first comes with it.")),
                ("groups", Node::group("Groups: a set of members with one role", vec![
                    ("list", Node::leaf("List the groups", "botkins team groups list", team_groups_list)),
                    ("save", Node::leaf("Make a group, or change a group's name or role", "botkins team groups save [<group>] [--name <text>] [--role <role>] [--yes]", team_groups_save)
                        .options(vec![Opt::text("name", "text", "The group's name (40 characters at most). A new group needs one"), Opt::text("role", "role", "The group's role (name or id). A new group needs one"), Opt::flag("yes", "Do not ask first")])
                        .details("Without a group, it makes a new one. With one, it changes what you name. A group that moves to a role with more rights or more bots gives its members more room: the command shows what is added and asks; with no terminal it needs --yes. A move to a role with less asks nothing.")),
                    ("remove", Node::leaf("Remove a group", "botkins team groups remove <group> [--move-to <group>] [--yes]", team_groups_remove)
                        .options(vec![Opt::text("move-to", "group", "Where the members, the open invites and the requests of this group go. Needed when it has any"), Opt::flag("yes", "Do not ask first")])
                        .details("The group Everyone cannot be removed. It takes a whole name or an id, not the start of one. The members, the open invites and the requests to join of the group move to the group named with --move-to. When that group's role has more rights, the move gives people more room: the command shows what is added and asks; with no terminal it needs --yes.")),
                ])
                    .details("A member is in one group, and the group's role decides what the member may do. The group Everyone is always there. A new person joins the group of the invite they used.")),
                ("invite", Node::leaf("Make an invite for a group, and print its code and link", "botkins team invite [--group <group>] [--days <1|7|30>] [--uses <1|5|25>]", team_invite)
                    .options(vec![Opt::text("group", "group", "The group the person joins (name or id). The default is Everyone"), Opt::text("days", "days", "How long the invite lasts: 1, 7 (the default) or 30"), Opt::text("uses", "uses", "How many people can join with it: 1 (the default), 5 or 25")])
                    .details("This prints the invite's code and its link once: handing them on is the point. Whoever has the code can ask to join. Nobody joins until you approve the request (`botkins team requests list`, then `approve`). No other command shows the code again, and the log names the invite by its id only. To end an invite, use `botkins team invites revoke`. A typed code finds this computer through the relay; with the relay off (`botkins relay status`) only the link works, and only where this computer can be reached.")),
                ("invites", Node::group("Invites: list them, or end one", vec![
                    ("list", Node::leaf("List the invites: group, status, uses and when they end", "botkins team invites list", team_invites_list)
                        .details("The status is open, used up, expired or revoked. WAITING counts the requests to join that came with the invite and still wait. The code is not shown: `botkins team invite` prints it once, when the invite is made.")),
                    ("revoke", Node::leaf("End an invite, so that its code does not work any more", "botkins team invites revoke <invite> [--yes]", team_invites_revoke)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("The invite is its id (`botkins team invites list`). A request that came with it before still waits for you: approve or deny it. Revoking cannot be undone. It asks first; with no terminal it needs --yes.")
                        .arguments(json!([{"name":"invite","required":true}]))),
                ])
                    .details("These commands never show an invite's code or link.")),
                ("requests", Node::group("Requests to join: people who used an invite and wait for you", vec![
                    ("list", Node::leaf("List the people who wait to join", "botkins team requests list", team_requests_list)),
                    ("approve", Node::leaf("Let a person into the team", "botkins team requests approve <request> [--group <group>] [--yes]", team_requests_approve)
                        .options(vec![Opt::text("group", "group", "Put the person in this group, not the invite's group"), Opt::flag("yes", "Do not ask first")])
                        .details("The request is the person's name or its id (`botkins team requests list`). The person joins the group of the invite, or the group named with --group, and has that group's role. The command shows who asks, the group and the role's rights, and asks; with no terminal it needs --yes. The bots keep their own tools when they work for a member: the role trims what they may use.")
                        .arguments(json!([{"name":"request","required":true}]))),
                    ("deny", Node::leaf("Turn a request away", "botkins team requests deny <request> [--yes]", team_requests_deny)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("The person is told that the owner did not approve. For 24 hours the same device gets that answer, and cannot ask again. It takes the person's whole name or the id. It asks first; with no terminal it needs --yes.")
                        .arguments(json!([{"name":"request","required":true}]))),
                ])),
                ("members", Node::group("Members: the people who joined", vec![
                    ("list", Node::leaf("List the members, with their group, role and devices", "botkins team members list", team_members_list)),
                    ("enrollment", Node::leaf("Allow or revoke enrollment of a member's own computers", "botkins team members enrollment <member> <on|off> [--yes]", team_members_enrollment)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("Use the full member name or id. Enrollment grants no tool access. Turning it off clears this member's desktop registrations. This asks first and needs --yes without a terminal.")
                        .arguments(json!([{"name":"member","required":true},{"name":"on|off","required":true}]))),
                    ("move", Node::leaf("Put a member in another group", "botkins team members move <member> <group> [--yes]", team_members_move)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("The member has the role of the new group. When that role has more rights or more bots, the move gives the member more room: the command shows what is added and asks; with no terminal it needs --yes. A move to a role with less asks nothing.")
                        .arguments(json!([{"name":"member","required":true},{"name":"group","required":true}]))),
                    ("rename", Node::leaf("Give a member another name", "botkins team members rename <member> <name>", team_members_rename)
                        .details("The name is up to 60 characters. It is the member's name everywhere: in the team, in chats and on their devices. It asks nothing, because it changes what the member may do in no way. The words after the member make the name, so `rename Sam Sam Lee` and `rename Sam \"Sam Lee\"` do the same.")
                        .arguments(json!([{"name":"member","required":true},{"name":"name","required":true,"many":true}]))),
                    ("remove", Node::leaf("Take a member out of the team", "botkins team members remove <member> [--yes]", team_members_remove)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("The member's devices are removed and their sessions end at once. They lose their place in the chats they were invited to. The chats they started stay. The spaces they made pass to you and become private, and what they were given in spaces ends. They need a new invite and your approval to come back. The command shows this and asks; with no terminal it needs --yes. It takes a whole name or an id, not the start of one.")
                        .arguments(json!([{"name":"member","required":true}]))),
                ])),
                ("chat", Node::group("The people in a chat: who started it, and who was invited", vec![
                    ("list", Node::leaf("List the people in a chat", "botkins team chat list <chat>", team_chat_list)),
                    ("invite", Node::leaf("Invite a person into a chat", "botkins team chat invite <chat> <person> [--yes]", team_chat_invite)
                        .options(vec![Opt::flag("yes", "Do not ask first")])
                        .details("The invited person sees the whole chat, with what was said in it before, and can send and answer in it. That makes the chat visible to one more person, so the command shows who and which chat, and asks; with no terminal it needs --yes. The person's role must be able to use the chat's bot.")
                        .arguments(json!([{"name":"chat","required":true},{"name":"person","required":true}]))),
                    ("remove", Node::leaf("Take a person out of a chat", "botkins team chat remove <chat> <person>", team_chat_remove)
                        .details("The person's place in the chat ends, and so does the chat's card on their phones. The person can be invited again. The one who started the chat stays.")
                        .arguments(json!([{"name":"chat","required":true},{"name":"person","required":true}]))),
                ])
                    .details("A chat is its id or its title. A person is a member's name or id, or `owner`. A chat holds up to 20 people. The invited see the chat, read it, send and answer in it. An invite does not widen a role: a person whose role cannot use the chat's bot cannot be invited.")),
                ("external", super::external::group()),
            ])
                .details("A person joins with an invite and the owner approves them. A member is in one group. A group has one role. A role says which rights its members have (agents (view, chat, create, manage, delete); today (view, use, create, manage, delete); skills (read, use, create, manage, delete); mcp (view, use, create, manage, delete); plugins (view, use, install, manage, uninstall); settings (view, manage); chats (view, create, invite, control, manage, delete, export, upload, voice); routines (view, use, create, manage, delete); workflows (view, use, approve, create, manage, delete); projects (view, contribute, deleteTodo, files); tasks (view, create, review); wiki (view, manage)) and which bots they see. An invite is for a group. `botkins team invite` makes one and prints its code once: whoever has the code can ask to join, and each request still waits for your approval (`botkins team requests approve`). The commands that give people more room, and the ones that cannot be taken back, show the change first and ask; with no terminal they need --yes.")),
    ]
}

/// The scopes of a role's rights, in the order the team shows them (`SCOPES` of `desktop/link/team.mjs`).
const SCOPES: [&str; 12] = ["agents", "today", "skills", "mcp", "plugins", "settings", "chats", "routines", "workflows", "projects", "tasks", "wiki"];
const MORE_ROOM: &str = "This gives people more room, so it needs a yes.";

fn nothing() -> &'static Value {
    static NULL: Value = Value::Null;
    &NULL
}

fn when(value: Option<&Value>) -> String {
    ago_now(value.unwrap_or(nothing()))
}

/// `n + " " + (n === 1 ? one : many)`.
fn count(n: &Value, one: &str, many: &str) -> String {
    format!("{} {}", js::string(n), if n.as_f64() == Some(1.0) && n.is_number() { one } else { many })
}

fn count_of(len: usize, one: &str, many: &str) -> String {
    count(&json!(len), one, many)
}

fn plural(n: Option<&Value>, one: &str) -> String {
    count(n.unwrap_or(&Value::Null), one, &format!("{one}s"))
}

/// `a ?? b`.
fn first<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        None | Some(Value::Null) => b,
        a => a,
    }
}

/// `a || b`.
fn either<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    if yes(a) { a } else { b }
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

fn two(context: &Context, what: &str) -> Result<(String, String)> {
    if context.args.len() != 2 {
        return Err(usage(what));
    }
    Ok((context.args[0].clone(), context.args[1].clone()))
}

fn call(context: &Context, method: &str, args: Vec<Value>) -> Result<Value> {
    context.call_with(method, args)
}

/// The text of a JSON file, or of standard input for "-", as an object.
fn json_from(context: &mut Context, path: &str) -> Result<Map> {
    let source =
        if path == "-" { read_all(context)? } else { read_text(path).map_err(|why| CliError::new(format!("The file {path} cannot be read: {why}")))? };
    let fail = |why: &str| usage(format!("The file {path} is not a JSON object: {why}"));
    if let Some(why) = crate::jsonerr::message(&source) {
        return Err(fail(&why));
    }
    match serde_json::from_str::<Value>(&source) {
        Ok(Value::Object(fields)) => Ok(fields),
        Ok(_) => Err(fail("It is not an object.")),
        Err(error) => Err(fail(&crate::client::json_message(&source, &error))),
    }
}

// ── How the team's parts are shown ──

fn bots_text(bots: Option<&Value>) -> String {
    match bots {
        Some(Value::String(word)) if word == "all" => "all bots".to_owned(),
        _ => {
            let list = items(bots);
            if list.is_empty() {
                "no bots".to_owned()
            } else {
                list.iter().map(|entry| safe(first(get(entry, "name"), get(entry, "id")))).collect::<Vec<_>>().join(", ")
            }
        }
    }
}

fn rights_of<'a>(rights: Option<&'a Value>, scope: &str) -> &'a [Value] {
    items(field(rights, scope))
}

fn rights_lines(rights: Option<&Value>) -> Vec<String> {
    SCOPES
        .iter()
        .map(|scope| {
            let list = rights_of(rights, scope);
            format!(
                "  {}{}{}",
                pad_end(scope, 9),
                if scope.len() >= 9 { " " } else { "" },
                if list.is_empty() { "none".to_owned() } else { jsv::join(list, ", ") }
            )
        })
        .collect()
}

fn rights_short(rights: Option<&Value>) -> String {
    let parts: Vec<String> = SCOPES
        .iter()
        .filter(|scope| !rights_of(rights, scope).is_empty())
        .map(|scope| format!("{scope}: {}", jsv::join(rights_of(rights, scope), " ")))
        .collect();
    if parts.is_empty() { "none".to_owned() } else { parts.join("; ") }
}

fn limits_text(role: &Value) -> Vec<String> {
    let mut lines = vec![format!("Chat runtime · {}", if yes(get(role, "isolated")) { "Isolated" } else { "Standard" })];
    for key in ["pages", "workflows"] {
        let shown = match get(role, key) {
            Some(Value::Array(list)) => {
                let joined = list.iter().map(|entry| safe(Some(entry))).collect::<Vec<_>>().join(", ");
                if joined.is_empty() { "none".to_owned() } else { joined }
            }
            _ => "all eligible".to_owned(),
        };
        lines.push(format!("{key} · {shown}"));
    }
    lines
}

fn projects_text(role: &Value) -> String {
    let names = items(get(role, "projects")).iter().map(|project| safe(first(get(project, "name"), get(project, "id")))).collect::<Vec<_>>().join(", ");
    format!("Projects: {}", if names.is_empty() { "none" } else { &names })
}

fn names_of(list: Option<&Value>) -> String {
    items(list).iter().map(|entry| safe(get(entry, "name"))).collect::<Vec<_>>().join(", ")
}

fn role_text(role: &Value) -> String {
    let mut lines = vec![format!("{}   {}{}", safe(get(role, "name")), show(get(role, "id")), if yes(get(role, "builtin")) { "   (built in)" } else { "" })];
    lines.extend(rights_lines(get(role, "rights")));
    lines.push(format!("Bots: {}", bots_text(get(role, "bots"))));
    lines.push(projects_text(role));
    lines.extend(limits_text(role));
    lines.push(if jsv::filled(get(role, "groups")) {
        format!("Groups: {}. Members: {}.", names_of(get(role, "groups")), show(get(role, "members")))
    } else {
        "No group has this role.".to_owned()
    });
    lines.join("\n")
}

fn roles_table(roles: &Value) -> String {
    let list = items(Some(roles));
    if list.is_empty() {
        return "No roles.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|role| {
            let bots = if get(role, "bots") == Some(&json!("all")) { "all".to_owned() } else { jsv::length(get(role, "bots")).to_string() };
            vec![safe(get(role, "name")), bots, names_of(get(role, "groups")), jsv::cell(get(role, "members")), jsv::cell(get(role, "id"))]
        })
        .collect();
    table(&["NAME", "BOTS", "GROUPS", "MEMBERS", "ID"], &rows)
}

fn optional(value: Option<&Value>) -> String {
    if yes(value) { safe(value) } else { String::new() }
}

fn groups_table(groups: &Value) -> String {
    let list = items(Some(groups));
    if list.is_empty() {
        return "No groups.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|group| {
            vec![
                safe(get(group, "name")),
                optional(get(group, "role")),
                jsv::cell(get(group, "members")),
                jsv::cell(get(group, "invites")),
                jsv::cell(get(group, "id")),
            ]
        })
        .collect();
    table(&["NAME", "ROLE", "MEMBERS", "OPEN INVITES", "ID"], &rows)
}

fn members_table(members: &Value) -> String {
    let list = items(Some(members));
    if list.is_empty() {
        return "No members yet. Make an invite with `botkins team invite`.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|entry| {
            vec![
                safe(get(entry, "name")),
                optional(get(entry, "group")),
                optional(get(entry, "role")),
                format!("{}{}", jsv::length(get(entry, "devices")), if yes(get(entry, "canEnrollDevices")) { " · May enroll" } else { "" }),
                if yes(get(entry, "joinedAt")) { when(get(entry, "joinedAt")) } else { String::new() },
                jsv::cell(get(entry, "id")),
            ]
        })
        .collect();
    table(&["NAME", "GROUP", "ROLE", "DEVICES", "JOINED", "ID"], &rows)
}

fn invites_table(invites: &Value) -> String {
    let list = items(Some(invites));
    if list.is_empty() {
        return "No invites. Make one with `botkins team invite`.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|entry| {
            vec![
                jsv::cell(get(entry, "id")),
                optional(get(entry, "group")),
                optional(get(entry, "role")),
                jsv::cell(get(entry, "status")),
                format!("{} of {}", show(get(entry, "uses")), show(get(entry, "maxUses"))),
                if get(entry, "status") == Some(&json!("open")) { when(get(entry, "expiresAt")) } else { String::new() },
                jsv::cell(get(entry, "requests")),
            ]
        })
        .collect();
    table(&["ID", "GROUP", "ROLE", "STATUS", "USES", "ENDS", "WAITING"], &rows)
}

fn person_name(entry: &Value) -> String {
    if yes(get(entry, "person")) { format!("{} ({})", show(get(entry, "person")), show(get(entry, "name"))) } else { show(get(entry, "name")) }
}

fn requests_table(requests: &Value) -> String {
    let list = items(Some(requests));
    if list.is_empty() {
        return "No one waits to join.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|entry| {
            vec![
                crate::shared::safe(&person_name(entry)),
                safe(either(get(entry, "platform"), get(entry, "kind"))),
                optional(get(entry, "group")),
                when(get(entry, "at")),
                jsv::cell(get(entry, "id")),
            ]
        })
        .collect();
    table(&["NAME", "DEVICE", "GROUP", "WHEN", "ID"], &rows)
}

fn team_text(team: &Value) -> String {
    let open = items(get(team, "invites")).iter().filter(|entry| get(entry, "status") == Some(&json!("open"))).count();
    [
        safe(get(team, "name")),
        format!(
            "Roles: {}. Groups: {}. Members: {}. Open invites: {open}. Requests waiting: {}.",
            jsv::length(get(team, "roles")),
            jsv::length(get(team, "groups")),
            jsv::length(get(team, "members")),
            jsv::length(get(team, "requests"))
        ),
        String::new(),
        "Roles".to_owned(),
        roles_table(get(team, "roles").unwrap_or(nothing())),
        String::new(),
        "Groups".to_owned(),
        groups_table(get(team, "groups").unwrap_or(nothing())),
        String::new(),
        "Members".to_owned(),
        members_table(get(team, "members").unwrap_or(nothing())),
        String::new(),
        "Invites".to_owned(),
        invites_table(get(team, "invites").unwrap_or(nothing())),
        String::new(),
        "Requests to join".to_owned(),
        requests_table(get(team, "requests").unwrap_or(nothing())),
    ]
    .join("\n")
}

/// What a change adds and takes away, in a line each.
fn change_lines(look: &Value) -> Vec<String> {
    let mut lines = Vec::new();
    if let Some(projects) = get(look, "projects").filter(|projects| yes(Some(projects))) {
        let (before, after) = (get(projects, "before").map(js::stringify), get(projects, "after").map(js::stringify));
        if before != after {
            let names = items(get(projects, "after")).iter().map(|project| safe(Some(project))).collect::<Vec<_>>().join(", ");
            lines.push(format!("Projects: {}.", if names.is_empty() { "none" } else { &names }));
        }
    }
    if jsv::filled(get(look, "added")) {
        lines.push(format!("Adds: {}.", jsv::join(items(get(look, "added")), ", ")));
    }
    if jsv::filled(get(look, "removed")) {
        lines.push(format!("Takes away: {}.", jsv::join(items(get(look, "removed")), ", ")));
    }
    let bots = get(look, "bots");
    if yes(field(bots, "widens")) {
        let after = field(bots, "after");
        let shown = if after == Some(&json!("all")) {
            "all bots".to_owned()
        } else {
            let list = items(after);
            if list.is_empty() { "no bots".to_owned() } else { list.iter().map(|id| safe(Some(id))).collect::<Vec<_>>().join(", ") }
        };
        lines.push(format!("Bots: more can be seen ({shown})."));
    }
    lines
}

fn team_audit(context: &mut Context) -> Result<i32> {
    let team = call(context, "team.get", vec![])?;
    let rows = match get(&team, "audit") {
        None | Some(Value::Null) => json!([]),
        Some(audit) => audit.clone(),
    };
    let list = items(Some(&rows));
    let text = if context.json {
        String::new()
    } else if list.is_empty() {
        "No team activity yet.".to_owned()
    } else {
        let mut cells = Vec::new();
        for entry in list {
            cells.push(vec![jsv::iso(get(entry, "at"))?, safe(get(entry, "name")), safe(get(entry, "action")), safe(get(entry, "target"))]);
        }
        table(&["WHEN", "PERSON", "ACTION", "ITEM"], &cells)
    };
    context.print(&rows, text);
    Ok(Exit::OK)
}

fn team_show(context: &mut Context) -> Result<i32> {
    let team = call(context, "team.get", vec![])?;
    context.print_with(&team, team_text);
    Ok(Exit::OK)
}

fn team_rename(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Give the team a name."));
    }
    let done = call(context, "team.rename", vec![json!(context.args.join(" "))])?;
    let text = format!("The team is called {} now.", safe(get(&done, "name")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_roles_list(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Name one role, or none."));
    }
    if let Some(role) = context.args.first().cloned() {
        let found = call(context, "team.role", vec![json!(role)])?;
        context.print_with(&found, role_text);
        return Ok(Exit::OK);
    }
    let roles = call(context, "team.roles", vec![])?;
    context.print_with(&roles, roles_table);
    Ok(Exit::OK)
}

/// `[].concat(old ?? [], more)`.
fn concat_list(old: Option<&Value>, more: Vec<&str>) -> Value {
    let mut list: Vec<Value> = match old {
        None | Some(Value::Null) => Vec::new(),
        Some(Value::Array(items)) => items.clone(),
        Some(other) => vec![other.clone()],
    };
    list.extend(more.into_iter().map(|word| json!(word)));
    Value::Array(list)
}

fn strings(words: Vec<&str>) -> Value {
    Value::Array(words.into_iter().map(|word| json!(word)).collect())
}

fn team_roles_save(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Name the role to change (its name or id), or none for a new role."));
    }
    let bot = context.options.many("bot").into_iter().map(str::to_owned).collect::<Vec<_>>();
    let bot: Vec<&str> = bot.iter().map(String::as_str).collect();
    let (all_bots, no_bots) = (context.flag("all-bots"), context.flag("no-bots"));
    if [all_bots, no_bots, !bot.is_empty()].into_iter().filter(|on| *on).count() > 1 {
        return Err(usage("Give --all-bots, --bot or --no-bots, only one of them."));
    }
    let mut change = match context.opt("file").map(str::to_owned) {
        Some(path) => json_from(context, &path)?,
        None => Map::new(),
    };
    if let Some(name) = context.opt("name") {
        change.insert("name".to_owned(), json!(name));
    }
    if let Some(from) = context.opt("from") {
        change.insert("from".to_owned(), json!(from));
    }
    let (allow, deny) = (context.options.many("allow"), context.options.many("deny"));
    if !allow.is_empty() {
        let merged = concat_list(change.get("allow"), allow);
        change.insert("allow".to_owned(), merged);
    }
    if !deny.is_empty() {
        let merged = concat_list(change.get("deny"), deny);
        change.insert("deny".to_owned(), merged);
    }
    let (isolated, standard) = (context.flag("isolated"), context.flag("standard"));
    if isolated && standard {
        return Err(usage("Choose one runtime."));
    }
    if isolated || standard {
        change.insert("isolated".to_owned(), json!(isolated));
    }
    for key in ["page", "workflow"] {
        let (all, none, some) = (context.flag(&format!("all-{key}s")), context.flag(&format!("no-{key}s")), context.options.many(key));
        if [all, none, !some.is_empty()].into_iter().filter(|on| *on).count() > 1 {
            return Err(usage(format!("Choose one {key} selection.")));
        }
        if all || none || !some.is_empty() {
            let chosen = if all {
                json!("all")
            } else if none {
                json!([])
            } else {
                strings(some)
            };
            change.insert(format!("{key}s"), chosen);
        }
    }
    let project = context.options.many("project");
    if !project.is_empty() && context.flag("no-projects") {
        return Err(usage("Give --project or --no-projects."));
    }
    if !project.is_empty() {
        change.insert("projects".to_owned(), strings(project));
    }
    if context.flag("no-projects") {
        change.insert("projects".to_owned(), json!([]));
    }
    if all_bots {
        change.insert("bots".to_owned(), json!("all"));
    }
    if no_bots {
        change.insert("bots".to_owned(), json!([]));
    }
    if !bot.is_empty() {
        change.insert("bots".to_owned(), strings(bot));
    }
    if change.is_empty() {
        return Err(usage("Give what the role has: --name, --allow, --deny, --all-bots, --bot or --no-bots (or --file)."));
    }
    let reference = context.args.first().map_or(Value::Null, |role| json!(role));
    let change = Value::Object(change);
    let look = call(context, "team.look", vec![json!("role"), reference.clone(), change.clone()])?;
    let is_new = yes(get(&look, "isNew"));
    let before = get(&look, "before").filter(|before| yes(Some(before)));
    let after = get(&look, "after").unwrap_or(nothing());
    let mut lines = vec![if is_new {
        format!(
            "A new role{}, as it will be:",
            if yes(get(&look, "from")) { format!(", from {}", safe(field(get(&look, "from"), "name"))) } else { String::new() }
        )
    } else {
        format!("The role {} ({}), as it will be:", safe(field(before, "name")), show(field(before, "id")))
    }];
    lines.push(format!("  {}", safe(get(after, "name"))));
    lines.extend(rights_lines(get(after, "rights")));
    lines.push(format!("  Bots: {}", bots_text(get(after, "bots"))));
    lines.push(format!("  {}", projects_text(after)));
    lines.extend(limits_text(after));
    if let Some(before) = before {
        lines.push(if jsv::filled(get(before, "groups")) {
            format!("Groups that have it: {}. Members: {}.", names_of(get(before, "groups")), show(get(before, "members")))
        } else {
            "No group has this role yet.".to_owned()
        });
    }
    if !is_new {
        let changes = change_lines(&look);
        if changes.is_empty() {
            lines.push("No right or bot changes.".to_owned());
        } else {
            lines.push("What changes:".to_owned());
            lines.extend(changes.iter().map(|line| format!("  {line}")));
        }
    }
    let widens = yes(get(&look, "widens"));
    if widens {
        lines.push(MORE_ROOM.to_owned());
    }
    context.err(&lines.join("\n"));
    if widens && !confirm(context, "Save the role?")? {
        return Ok(Exit::FAILED);
    }
    let saved = call(context, "team.saveRole", vec![reference, change, if widens { json!({"agreed": true}) } else { Value::Null }])?;
    let text = format!(
        "{}{} ({}).",
        if yes(get(&saved, "created")) { "Made the role " } else { "Saved the role " },
        safe(get(&saved, "name")),
        show(get(&saved, "id"))
    );
    context.print(&saved, text);
    Ok(Exit::OK)
}

fn team_roles_remove(context: &mut Context) -> Result<i32> {
    let role = one(context, "Name the role (its name or id).")?;
    let found = call(context, "team.look", vec![json!("removeRole"), json!(role)])?;
    if jsv::filled(get(&found, "groups")) {
        return Err(CliError::new(format!(
            "Move every group off the role {} before you remove it: {} (`botkins team groups save`).",
            safe(get(&found, "name")),
            names_of(get(&found, "groups"))
        )));
    }
    context.err(&format!(
        "This removes the role {} ({}). It has {}. No group has it. You can make a role again with `botkins team roles save`.",
        safe(get(&found, "name")),
        show(get(&found, "id")),
        rights_short(get(&found, "rights"))
    ));
    if !confirm(context, "Remove the role?")? {
        return Ok(Exit::FAILED);
    }
    let gone = call(context, "team.removeRole", vec![get(&found, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Removed the role {}.", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn team_groups_list(context: &mut Context) -> Result<i32> {
    let groups = call(context, "team.groups", vec![])?;
    context.print_with(&groups, groups_table);
    Ok(Exit::OK)
}

fn team_groups_save(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Name the group to change (its name or id), or none for a new group."));
    }
    let mut change = Map::new();
    if let Some(name) = context.opt("name") {
        change.insert("name".to_owned(), json!(name));
    }
    if let Some(role) = context.opt("role") {
        change.insert("role".to_owned(), json!(role));
    }
    if change.is_empty() {
        return Err(usage("Give --name or --role."));
    }
    let reference = context.args.first().map_or(Value::Null, |group| json!(group));
    let change = Value::Object(change);
    let look = call(context, "team.look", vec![json!("group"), reference.clone(), change.clone()])?;
    let is_new = yes(get(&look, "isNew"));
    let was = get(&look, "was").filter(|was| yes(Some(was)));
    let role = get(&look, "role");
    let mut lines = vec![format!(
        "{}{}{} will have the role {}{}.",
        if is_new { "A new group " } else { "The group " },
        safe(get(&look, "name")),
        if is_new { String::new() } else { format!(" ({})", show(get(&look, "id"))) },
        safe(field(role, "name")),
        match was {
            Some(was) if get(was, "id") != field(role, "id") => format!(", not {} as now", safe(get(was, "name"))),
            _ => String::new(),
        }
    )];
    if !is_new {
        lines.push(format!("{} and {} are in this group.", plural(get(&look, "members"), "member"), plural(get(&look, "invites"), "open invite")));
    }
    lines.extend(change_lines(&look));
    let widens = yes(get(&look, "widens"));
    if widens {
        lines.push(MORE_ROOM.to_owned());
    }
    context.err(&lines.join("\n"));
    if widens && !confirm(context, "Save the group?")? {
        return Ok(Exit::FAILED);
    }
    let saved = call(context, "team.saveGroup", vec![reference, change, if widens { json!({"agreed": true}) } else { Value::Null }])?;
    let text = format!(
        "{}{} ({}).",
        if yes(get(&saved, "created")) { "Made the group " } else { "Saved the group " },
        safe(get(&saved, "name")),
        show(get(&saved, "id"))
    );
    context.print(&saved, text);
    Ok(Exit::OK)
}

fn team_groups_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the group (its name or id).")?;
    let target = context.opt("move-to").map_or(Value::Null, |group| json!(group));
    let look = call(context, "team.look", vec![json!("removeGroup"), json!(reference), target])?;
    let moves = yes(get(&look, "moves"));
    let to = get(&look, "to").filter(|to| yes(Some(to)));
    let tally = format!(
        "{}, {} and {}",
        plural(get(&look, "members"), "member"),
        plural(get(&look, "invites"), "open invite"),
        plural(get(&look, "requests"), "request")
    );
    if moves && to.is_none() {
        return Err(usage(format!("The group {} has {tally}. Choose a group to move them to with --move-to.", safe(get(&look, "name")))));
    }
    let mut lines = vec![format!("This removes the group {} ({}).", safe(get(&look, "name")), show(get(&look, "id")))];
    match (moves, to) {
        (true, Some(to)) => {
            lines.push(format!("Its {tally} move to the group {} (role {}).", safe(get(to, "name")), safe(Some(jsv::or(get(to, "role"), &json!("none"))))));
            lines.extend(change_lines(&look));
            if yes(get(&look, "widens")) {
                lines.push(MORE_ROOM.to_owned());
            }
        }
        _ => lines.push("No member, invite or request is in it.".to_owned()),
    }
    context.err(&lines.join("\n"));
    let asks = jsv::number(get(&look, "moves")) > 0.0 && yes(get(&look, "widens"));
    if asks && !confirm(context, "Remove the group?")? {
        return Ok(Exit::FAILED);
    }
    let gone = call(
        context,
        "team.removeGroup",
        vec![
            get(&look, "id").cloned().unwrap_or(Value::Null),
            field(to, "id").cloned().unwrap_or(Value::Null),
            if asks { json!({"agreed": true}) } else { Value::Null },
        ],
    )?;
    let moved = if yes(get(&gone, "moved")) {
        format!(
            " {} moved to {}.",
            count(get(&gone, "moved").unwrap_or(nothing()), "member, invite or request", "members, invites and requests"),
            safe(field(get(&gone, "to"), "name"))
        )
    } else {
        String::new()
    };
    let text = format!("Removed the group {}.{moved}", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn team_invite(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no word. Name the group with --group."));
    }
    let number = |value: &str, name: &str| -> Result<Value> {
        if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(usage(format!("--{name} is a number.")));
        }
        Ok(json::number(js::parse_number(value)))
    };
    let mut options = Map::new();
    if let Some(group) = context.opt("group") {
        options.insert("group".to_owned(), json!(group));
    }
    if let Some(days) = context.opt("days") {
        options.insert("days".to_owned(), number(days, "days")?);
    }
    if let Some(uses) = context.opt("uses") {
        options.insert("uses".to_owned(), number(uses, "uses")?);
    }
    let made = call(context, "team.invite", vec![Value::Object(options)])?;
    let text = if context.json {
        String::new()
    } else {
        let mut lines = vec![
            format!(
                "Made an invite for the group {}{}. It ends {} and takes {}. Its id is {}.",
                safe(get(&made, "group")),
                if yes(get(&made, "role")) { format!(" (role {})", safe(get(&made, "role"))) } else { String::new() },
                when(get(&made, "expiresAt")),
                count(get(&made, "maxUses").unwrap_or(nothing()), "person", "people"),
                show(get(&made, "id"))
            ),
            format!("Code: {}", show(get(&made, "code"))),
            format!("Link: {}", show(get(&made, "link"))),
            "Whoever has the code can ask to join. You still approve each request: `botkins team requests list`, then `botkins team requests approve <request>`.".to_owned(),
            "This is the only time a command shows the code.".to_owned(),
        ];
        if !yes(get(&made, "relay")) {
            lines.push("The relay is off, so a typed code cannot find this computer by itself. The link works only where this computer can be reached (`botkins relay on`).".to_owned());
        }
        lines.join("\n")
    };
    context.print(&made, text);
    Ok(Exit::OK)
}

fn team_invites_list(context: &mut Context) -> Result<i32> {
    let invites = call(context, "team.invites", vec![])?;
    context.print_with(&invites, invites_table);
    Ok(Exit::OK)
}

fn team_invites_revoke(context: &mut Context) -> Result<i32> {
    let invite = one(context, "Name the invite (its id).")?;
    let found = call(context, "team.look", vec![json!("revokeInvite"), json!(invite)])?;
    if get(&found, "status") == Some(&json!("revoked")) {
        return Err(CliError::new("That invite is revoked already."));
    }
    let waiting = if yes(get(&found, "requests")) {
        format!(" {} that came with it still wait for you.", plural(get(&found, "requests"), "request"))
    } else {
        String::new()
    };
    context.err(&format!(
        "This ends the invite {} for the group {}. Its code does not work any more.{waiting}",
        show(get(&found, "id")),
        safe(first(get(&found, "group"), get(&found, "groupId")))
    ));
    if !confirm(context, "Revoke the invite?")? {
        return Ok(Exit::FAILED);
    }
    let done = call(context, "team.revokeInvite", vec![get(&found, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Revoked the invite {}.", show(get(&done, "id")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_requests_list(context: &mut Context) -> Result<i32> {
    let requests = call(context, "team.requests", vec![])?;
    context.print_with(&requests, requests_table);
    Ok(Exit::OK)
}

fn team_requests_approve(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the request (the person's name or its id).")?;
    let group_option = context.opt("group").map(str::to_owned);
    let look = call(context, "team.look", vec![json!("approve"), json!(reference), group_option.as_ref().map_or(Value::Null, |group| json!(group))])?;
    let asked = get(&look, "request").unwrap_or(nothing());
    let device = {
        let named = safe(either(get(asked, "platform"), get(asked, "kind")));
        if named.is_empty() { "a device".to_owned() } else { named }
    };
    let group = get(&look, "group").filter(|group| yes(Some(group)));
    let role = get(&look, "role").filter(|role| yes(Some(role)));
    let mut lines = vec![format!("This lets {} into the team, on {device}, {}.", crate::shared::safe(&person_name(asked)), when(get(asked, "at")))];
    lines.push(match group {
        Some(group) => format!("Group: {}{}.", safe(get(group, "name")), role.map_or_else(String::new, |role| format!(", role {}", safe(get(role, "name"))))),
        None => "Group: the one of its invite.".to_owned(),
    });
    if let Some(role) = role {
        lines.push("Rights:".to_owned());
        lines.extend(rights_lines(get(role, "rights")));
        lines.push(format!("Bots they see: {}", bots_text(get(role, "bots"))));
        lines.push(projects_text(role));
    }
    lines.push("They can then use this computer's bots within those rights.".to_owned());
    context.err(&lines.join("\n"));
    if !confirm(context, "Let this person in?")? {
        return Ok(Exit::FAILED);
    }
    let mut request = Map::new();
    if let (Some(group), Some(_)) = (group, &group_option) {
        request.insert("group".to_owned(), get(group, "id").cloned().unwrap_or(Value::Null));
    }
    request.insert("agreed".to_owned(), json!(true));
    let done = call(context, "team.approve", vec![get(asked, "id").cloned().unwrap_or(Value::Null), Value::Object(request)])?;
    let text = match get(&done, "member").filter(|member| yes(Some(member))) {
        Some(member) => format!("Approved. {} is a member ({}).", safe(get(member, "name")), show(get(member, "id"))),
        None => "Approved. The person is a member now.".to_owned(),
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_requests_deny(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the request (the person's name or its id).")?;
    let found = call(context, "team.look", vec![json!("deny"), json!(reference)])?;
    context.err(&format!(
        "This turns away {}. The person is told that the owner did not approve, and cannot ask again for 24 hours.",
        crate::shared::safe(&person_name(&found))
    ));
    if !confirm(context, "Deny the request?")? {
        return Ok(Exit::FAILED);
    }
    let done = call(context, "team.deny", vec![get(&found, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Denied the request {}.", show(get(&done, "denied")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_members_list(context: &mut Context) -> Result<i32> {
    let members = call(context, "team.members", vec![])?;
    context.print_with(&members, members_table);
    Ok(Exit::OK)
}

fn team_members_enrollment(context: &mut Context) -> Result<i32> {
    let (who, mode) = two(context, "Name the member, then choose on or off.")?;
    let allow = match mode.as_str() {
        "on" => true,
        "off" => false,
        _ => return Err(usage("Choose on or off.")),
    };
    let look = call(context, "team.look", vec![json!("enrollment"), json!(who)])?;
    let name = safe(get(&look, "name"));
    let id = get(&look, "id").cloned().unwrap_or(Value::Null);
    context.err(&format!("{} ({})", name, safe(Some(&id))));
    let question = if allow { "Allow this member to enroll their own computers?" } else { "Revoke enrollment and clear their desktop registrations?" };
    if !confirm(context, question)? {
        return Ok(Exit::FAILED);
    }
    let done = call(context, "team.setDeviceEnrollment", vec![id, json!(allow), json!({"agreed": true})])?;
    context.print(&done, format!("Device enrollment for {name} is {mode}."));
    Ok(Exit::OK)
}

fn team_members_move(context: &mut Context) -> Result<i32> {
    let (who, to) = two(context, "Name the member, then the group.")?;
    let look = call(context, "team.look", vec![json!("move"), json!(who), json!(to)])?;
    if yes(get(&look, "same")) {
        let mut moved = look.as_object().cloned().unwrap_or_default();
        moved.insert("moved".to_owned(), json!(false));
        let text = format!("The member {} is in the group {} already.", safe(field(get(&look, "member"), "name")), safe(field(get(&look, "to"), "name")));
        context.print(&Value::Object(moved), text);
        return Ok(Exit::OK);
    }
    let (member, from, target) = (get(&look, "member"), get(&look, "from"), get(&look, "to"));
    let mut lines = vec![format!(
        "This moves {} ({}) from the group {} (role {}) to {} (role {}).",
        safe(field(member, "name")),
        show(field(member, "id")),
        safe(first(field(from, "name"), field(from, "id"))),
        safe(Some(jsv::or(field(from, "role"), &json!("none")))),
        safe(field(target, "name")),
        safe(Some(jsv::or(field(target, "role"), &json!("none"))))
    )];
    lines.extend(change_lines(&look));
    let widens = yes(get(&look, "widens"));
    if widens {
        lines.push(MORE_ROOM.to_owned());
    }
    context.err(&lines.join("\n"));
    if widens && !confirm(context, "Move the member?")? {
        return Ok(Exit::FAILED);
    }
    let done = call(
        context,
        "team.moveMember",
        vec![
            field(member, "id").cloned().unwrap_or(Value::Null),
            field(target, "id").cloned().unwrap_or(Value::Null),
            if widens { json!({"agreed": true}) } else { Value::Null },
        ],
    )?;
    let text = format!("{} is in the group {} now.", safe(get(&done, "name")), safe(Some(jsv::or(get(&done, "group"), &json!("")))));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_members_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Name the member, then the new name."));
    }
    let who = context.args[0].clone();
    let done = call(context, "team.renameMember", vec![json!(who), json!(context.args[1..].join(" "))])?;
    let text = format!("{} is called {} now.", safe(Some(jsv::or(get(&done, "previous"), &json!(who)))), safe(get(&done, "name")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_members_remove(context: &mut Context) -> Result<i32> {
    let member = one(context, "Name the member (its name or id).")?;
    let look = call(context, "team.look", vec![json!("removeMember"), json!(member)])?;
    let who = get(&look, "member");
    let devices = items(get(&look, "devices"));
    let lines = [
        format!(
            "This takes {} ({}) out of the team. The member is in the group {} (role {}).",
            safe(field(who, "name")),
            show(field(who, "id")),
            safe(Some(jsv::or(get(&look, "group"), &json!("none")))),
            safe(Some(jsv::or(get(&look, "role"), &json!("none"))))
        ),
        if devices.is_empty() {
            "They have no device.".to_owned()
        } else {
            format!(
                "Their {} go now and their sessions end at once: {}.",
                count_of(devices.len(), "device", "devices"),
                devices.iter().map(|entry| safe(get(entry, "name"))).collect::<Vec<_>>().join(", ")
            )
        },
        format!(
            "They lose their place in {} they were invited to. The {} they started stay.",
            plural(get(&look, "chatsInvited"), "chat"),
            plural(get(&look, "chatsStarted"), "chat")
        ),
        "The spaces they made pass to you and become private. What they were given in spaces ends.".to_owned(),
        "This cannot be undone: they need a new invite and your approval to come back.".to_owned(),
    ];
    context.err(&lines.join("\n"));
    if !confirm(context, "Remove the member?")? {
        return Ok(Exit::FAILED);
    }
    let gone = call(context, "team.removeMember", vec![field(who, "id").cloned().unwrap_or(Value::Null), json!({"agreed": true})])?;
    let text = format!("Removed {} from the team.", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn chat_word(chat: Option<&Value>) -> String {
    let named = first(field(chat, "title"), field(chat, "id"));
    shell_word(&show(named), &show(field(chat, "id")))
}

fn team_chat_list(context: &mut Context) -> Result<i32> {
    let chat = one(context, "Name the chat (its title or id).")?;
    let found = call(context, "team.chatPeople", vec![json!(chat)])?;
    let rows: Vec<Vec<String>> = items(get(&found, "people"))
        .iter()
        .map(|entry| {
            vec![if yes(get(entry, "name")) { safe(get(entry, "name")) } else { String::new() }, jsv::cell(get(entry, "id")), jsv::cell(get(entry, "is"))]
        })
        .collect();
    let text = table(&["NAME", "ID", "IS"], &rows);
    context.print(&found, text);
    Ok(Exit::OK)
}

fn team_chat_invite(context: &mut Context) -> Result<i32> {
    let (chat, who) = two(context, "Name the chat, then the person.")?;
    let found = call(context, "team.chatPeople", vec![json!(chat)])?;
    let shown = get(&found, "chat");
    context.err(&format!(
        "This lets {} see the chat {} ({}): all of it, with what was said before, and they can send and answer in it. {} can see it now.",
        crate::shared::safe(&who),
        chat_word(shown),
        show(field(shown, "id")),
        count_of(jsv::length(get(&found, "people")), "person", "people")
    ));
    if !confirm(context, "Invite the person into the chat?")? {
        return Ok(Exit::FAILED);
    }
    let done = call(context, "team.inviteToChat", vec![json!(chat), json!(who), json!({"agreed": true})])?;
    let person = get(&done, "person");
    let text = format!(
        "{} is in the chat {}. {} in all.",
        safe(first(field(person, "name"), field(person, "id"))),
        chat_word(get(&done, "chat")),
        count_of(jsv::length(get(&done, "people")), "person", "people")
    );
    context.print(&done, text);
    Ok(Exit::OK)
}

fn team_chat_remove(context: &mut Context) -> Result<i32> {
    let (chat, who) = two(context, "Name the chat, then the person.")?;
    let done = call(context, "team.removeFromChat", vec![json!(chat), json!(who)])?;
    let person = get(&done, "person");
    let text = format!(
        "{} is out of the chat {}. {} left.",
        safe(first(field(person, "name"), field(person, "id"))),
        chat_word(get(&done, "chat")),
        count_of(jsv::length(get(&done, "people")), "person", "people")
    );
    context.print(&done, text);
    Ok(Exit::OK)
}
