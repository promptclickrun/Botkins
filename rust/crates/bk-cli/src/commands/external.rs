//! The commands of `desktop/cli/commands/external-agents.mjs`, under `botkins team`.

use std::{
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::OpenOptionsExt,
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::confirm,
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::{node_error, read_text, safe},
};
use bk_base::{Map, Value, js, json};

/// `botkins team external`.
pub fn group() -> Node {
    Node::group("Manage external agents, invitations, templates and scoped bot or resource access", vec![
        ("show", Node::leaf("Show external agents, delivery status, open invitations and templates", "botkins team external show", external_show)),
        ("detail", Node::leaf("Inspect one external agent's policy, credentials, delivery status and history", "botkins team external detail <agent>", external_detail)),
        ("invite", Node::leaf("Create a single-use invitation for an external agent", "botkins team external invite --out <path> [--role <role>] [--note <text>] [--days <n>] [--minutes <n>] [--client <kind>] [--pickup <mode>] [--interval <n>] [--mode <mode>] [--bot <id>…] [--grant <grant>…] [--deny-bot <id>…] [--overrides <json>] [--file <path>]", external_invite)
            .options(vec![Opt::text("out", "path", "New private file for the one-time value (required)"), Opt::text("role", "role", "Template or role name or id (default: Messenger)"), Opt::text("note", "text", "Optional label or display note for the invitation"), Opt::text("days", "n", "Expiry in days (1 to 30)"), Opt::text("minutes", "n", "Expiry in minutes (10 to 43200)"), Opt::text("client", "kind", "Client interface (cli, mcp, sdk, a2a, json)"), Opt::text("pickup", "mode", "Pickup mode (manual, scheduled, live)"), Opt::text("interval", "n", "Scheduled check interval in minutes (5 to 60)"), Opt::text("mode", "mode", "Bot selector mode (none, selected, all, allExcept)"), Opt::many("bot", "id", "Bot id for initial overrides (repeatable)"), Opt::many("grant", "grant", "Bot grant (view, send, receive, delegate; repeatable)"), Opt::many("deny-bot", "id", "Explicitly deny a bot (repeatable)"), Opt::text("overrides", "json", "Initial PolicyOverrides as JSON"), Opt::text("file", "path", "Read initial PolicyOverrides JSON from a file")])),
        ("invite-revoke", Node::leaf("Revoke an open external agent invitation", "botkins team external invite-revoke <invitation-id> [--yes]", external_invite_revoke)
            .options(vec![Opt::flag("yes", "Do not ask first")])),
        ("role", Node::leaf("Change an external agent's template or role", "botkins team external role <agent> <role>", external_role)),
        ("access", Node::leaf("Set an external agent's bot and resource access overrides", "botkins team external access <agent> [--overrides <json>] [--file <path>] [--mode <mode>] [--bot <id>…] [--grant <grant>…] [--deny-bot <id>…]", external_access)
            .options(vec![Opt::text("overrides", "json", "PolicyOverrides as JSON"), Opt::text("file", "path", "Read PolicyOverrides JSON from a file"), Opt::text("mode", "mode", "Bot selector mode (none, selected, all, allExcept)"), Opt::many("bot", "id", "Bot id (repeatable)"), Opt::many("grant", "grant", "Bot grant (view, send, receive, delegate; repeatable)"), Opt::many("deny-bot", "id", "Explicitly deny a bot (repeatable)")])),
        ("setup", Node::leaf("Update an external agent's client interface and expected pickup mode", "botkins team external setup <agent> [--client <kind>] [--pickup <mode>] [--interval <n>]", external_setup)
            .options(vec![Opt::text("client", "kind", "Client interface (cli, mcp, sdk, a2a, json)"), Opt::text("pickup", "mode", "Pickup mode (manual, scheduled, live)"), Opt::text("interval", "n", "Scheduled check interval in minutes (5 to 60)")])),
        ("revoke", Node::leaf("Revoke an external agent's access across all connections", "botkins team external revoke <agent> [--yes]", external_revoke)
            .options(vec![Opt::flag("yes", "Do not ask first")])),
        ("roles-save", Node::leaf("Create or update a custom external agent template/role", "botkins team external roles-save --name <name> [--id <id>] [--policy <json>] [--file <path>]", external_roles_save)
            .options(vec![Opt::text("name", "name", "Template name (up to 60 characters)"), Opt::text("id", "id", "Existing custom template id to update"), Opt::text("policy", "json", "Policy as JSON"), Opt::text("file", "path", "Read Policy JSON from a file")])),
        ("roles-delete", Node::leaf("Delete an unused custom external agent template/role", "botkins team external roles-delete <role> [--yes]", external_roles_delete)
            .options(vec![Opt::flag("yes", "Do not ask first")])),
        ("credential-issue", Node::leaf("Issue an additional credential for an external agent", "botkins team external credential-issue <agent> --out <path>", external_credential_issue)
            .options(vec![Opt::text("out", "path", "New private file for the one-time value (required)")])),
        ("credential-rotate", Node::leaf("Rotate an active external agent credential", "botkins team external credential-rotate <credential-id> --out <path>", external_credential_rotate)
            .options(vec![Opt::text("out", "path", "New private file for the one-time value (required)")])),
        ("credential-revoke", Node::leaf("Revoke one external agent credential", "botkins team external credential-revoke <credential-id> [--yes]", external_credential_revoke)
            .options(vec![Opt::flag("yes", "Do not ask first")])),
        ("audit", Node::leaf("Show external agent access history", "botkins team external audit [<agent>] [--limit <n>]", external_audit)
            .options(vec![Opt::text("limit", "n", "Maximum entries (1 to 500)")])),
    ])
        .details("Each external agent has a separate Inbox on this computer. Save one-time codes and tokens to a new private file with --out. Keep that file outside your project.")
}

const GRANTS: [&str; 4] = ["view", "send", "receive", "delegate"];
const AGENT: &str = "Give an external agent name or id.";

fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn text(value: &Value, key: &str) -> String {
    show(get(value, key))
}

fn cell(value: &Value, key: &str) -> String {
    jsv::cell(get(value, key))
}

/// `value.key || ""`.
fn or_empty(value: &Value, key: &str) -> String {
    let held = get(value, key);
    if yes(held) { show(held) } else { String::new() }
}

fn ago(value: &Value, key: &str) -> String {
    ago_now(&get(value, key).cloned().unwrap_or(Value::Null))
}

/// `safe(p.profile?.name || p.id)`.
fn agent_name(principal: Option<&Value>) -> String {
    let name = field(field(principal, "profile"), "name");
    if yes(name) { jsv::safe(name) } else { jsv::safe(field(principal, "id")) }
}

fn given<'a>(context: &'a Context, name: &str) -> Option<&'a str> {
    context.opt(name).filter(|value| !value.is_empty())
}

fn many(context: &Context, name: &str) -> Vec<String> {
    context.options.many(name).iter().map(|value| (*value).to_owned()).collect()
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// Makes a call that gives a secret once, and writes it to the new private file of --out. The rest of the answer is
/// returned; the secret is in the file alone. A call that fails leaves no file.
fn save_private(context: &mut Context, method: &str, argument: Value) -> Result<Value> {
    let path = given(context, "out").map(str::to_owned).ok_or_else(|| usage("Give --out with a new private file path."))?;
    let mut file =
        OpenOptions::new().write(true).create_new(true).mode(0o600).open(&path).map_err(|error| CliError::new(node_error(&error, "open", Some(&path))))?;
    let saved = context.call(method, [argument]).and_then(|result| {
        let mut summary = result.as_object().cloned().unwrap_or_default();
        let code = summary.shift_remove("code");
        let token = summary.shift_remove("token");
        let secret = code.filter(|code| !code.is_null()).or(token);
        let Some(secret) = secret.as_ref().and_then(Value::as_str) else {
            return Err(CliError::new("The answer had no code to save."));
        };
        file.write_all(secret.as_bytes()).map_err(|error| CliError::new(node_error(&error, "write", None)))?;
        Ok(Value::Object(summary))
    });
    drop(file);
    if saved.is_err() {
        let _ = fs::remove_file(&path);
    }
    saved
}

/// The JSON object of an option, or of a file, which goes before it.
fn object_of(context: &Context, option: &str, label: &str) -> Result<Option<Value>> {
    let mut source = context.opt(option).map(str::to_owned);
    if let Some(path) = given(context, "file") {
        source = Some(read_text(path).map_err(|why| usage(format!("Could not read {label} file: {why}")))?);
    }
    let Some(source) = source.filter(|source| !source.is_empty()) else { return Ok(None) };
    let wrong = |why: String| usage(format!("Invalid {label} JSON: {why}"));
    if let Some(why) = crate::jsonerr::message(&source) {
        return Err(wrong(why));
    }
    let parsed = js::parse(&source).map_err(|error| wrong(crate::client::json_message(&source, &error)))?;
    if !parsed.is_object() {
        return Err(wrong("expected a JSON object".to_owned()));
    }
    Ok(Some(parsed))
}

/// The overrides that --mode, --bot, --grant and --deny-bot make; nothing when none is given.
fn bot_overrides(context: &Context) -> Result<Option<Value>> {
    let bots = many(context, "bot");
    let grants = many(context, "grant");
    let denied = many(context, "deny-bot");
    let mode = context.opt("mode");
    if mode.is_none_or(str::is_empty) && bots.is_empty() && grants.is_empty() && denied.is_empty() {
        return Ok(None);
    }
    let mode = mode.unwrap_or("selected");
    if !["none", "selected", "all", "allExcept"].contains(&mode) {
        return Err(usage("Choose --mode none, selected, all, or allExcept."));
    }
    let grants: Vec<String> = if grants.is_empty() { ["view", "send", "receive"].map(str::to_owned).to_vec() } else { grants };
    if grants.iter().any(|grant| !GRANTS.contains(&grant.as_str())) {
        return Err(usage("Choose --grant from view, send, receive, delegate."));
    }
    let selector = if mode == "selected" || mode == "allExcept" { json!({"mode": mode, "ids": bots}) } else { json!({"mode": mode}) };
    let mut chosen = Map::new();
    for grant in grants {
        chosen.insert(grant, selector.clone());
    }
    let mut all = Map::new();
    all.insert("bots".to_owned(), Value::Object(chosen));
    if !denied.is_empty() {
        let mut deny = Map::new();
        for id in denied {
            deny.insert(id, json!(["*"]));
        }
        all.insert("deny".to_owned(), json!({"bots": deny}));
    }
    Ok(Some(Value::Object(all)))
}

/// `{ client?, pickup?, intervalMinutes? }` from the options.
fn setup_of(context: &Context) -> Map {
    let mut setup = Map::new();
    for name in ["client", "pickup"] {
        if let Some(value) = given(context, name) {
            setup.insert(name.to_owned(), json!(value));
        }
    }
    if let Some(interval) = given(context, "interval") {
        setup.insert("intervalMinutes".to_owned(), bk_base::json::number(js::to_number(&json!(interval))));
    }
    setup
}

fn overview_text(overview: &Value) -> String {
    let principals = items(get(overview, "principals"));
    let status = |wanted: &str| principals.iter().filter(|one| get(one, "status").and_then(Value::as_str) == Some(wanted)).collect::<Vec<_>>();
    let active = status("active");
    let revoked = status("revoked");
    let open: Vec<&Value> = items(get(overview, "invitations")).iter().filter(|one| get(one, "state").and_then(Value::as_str) == Some("open")).collect();
    let listener = get(overview, "listener");
    let mut sections = vec![if yes(field(listener, "active")) {
        format!("Listener: active on 127.0.0.1:{} ({})", show(field(listener, "port")), show(field(listener, "discoveryPath")))
    } else {
        "Listener: off (set BOTKINS_EXTERNAL_PORT to enable the local Inbox listener)".to_owned()
    }];
    if active.is_empty() {
        sections.push("\nNo active external agents.".to_owned());
    } else {
        let rows: Vec<Vec<String>> = active
            .iter()
            .map(|one| {
                let observed = field(get(one, "delivery"), "observed");
                vec![
                    agent_name(Some(one)),
                    text(one, "botCount"),
                    said(one, "roleName"),
                    if yes(observed) { show(observed) } else { "unverified".to_owned() },
                    if yes(get(one, "lastActivityAt")) { ago(one, "lastActivityAt") } else { "never".to_owned() },
                    cell(one, "id"),
                ]
            })
            .collect();
        sections.push(format!("\nActive external agents:\n{}", table(&["AGENT", "BOTS", "TEMPLATE", "STATUS", "LAST ACTIVITY", "ID"], &rows)));
    }
    if !open.is_empty() {
        let rows: Vec<Vec<String>> = open
            .iter()
            .map(|one| {
                let note = get(one, "note").filter(|note| yes(Some(note))).map_or_else(String::new, |note| jsv::safe(Some(note)));
                vec![cell(one, "id"), said(one, "roleName"), note, jsv::iso(get(one, "expiresAt")).unwrap_or_default()]
            })
            .collect();
        sections.push(format!("\nOpen invitations:\n{}", table(&["ID", "TEMPLATE", "NOTE", "EXPIRES"], &rows)));
    }
    let roles: Vec<Vec<String>> = items(get(overview, "roles"))
        .iter()
        .map(|role| vec![said(role, "name"), if yes(get(role, "template")) { "built-in" } else { "custom" }.to_owned(), cell(role, "id")])
        .collect();
    sections.push(format!("\nTemplates:\n{}", table(&["NAME", "KIND", "ID"], &roles)));
    if !revoked.is_empty() {
        sections.push(format!("\nRevoked agents: {}", revoked.len()));
    }
    sections.join("\n")
}

fn external_show(context: &mut Context) -> Result<i32> {
    let overview = context.call("team.external.overview", [])?;
    if !context.json {
        // A time that is not one ends the command, as `toISOString` does.
        for one in items(get(&overview, "invitations")).iter().filter(|one| get(one, "state").and_then(Value::as_str) == Some("open")) {
            jsv::iso(get(one, "expiresAt"))?;
        }
    }
    context.print_with(&overview, overview_text);
    Ok(Exit::OK)
}

fn detail_text(detail: &Value) -> String {
    let principal = get(detail, "principal");
    let delivery = field(principal, "delivery");
    let of = |key: &str| show(field(principal, key));
    let sent = |key: &str| show(field(delivery, key));
    let mut lines = vec![
        format!("{} ({})", agent_name(principal), of("id")),
        format!("Status: {} · Template: {} ({})", of("status"), jsv::safe(field(principal, "roleName")), of("roleId")),
        format!(
            "Delivery: {} ({}, preference: {}, {} registered webhook(s), {} pending)",
            sent("observed"),
            sent("client"),
            sent("pickup"),
            sent("webhooks"),
            sent("queued")
        ),
        format!("Active credentials: {}", of("activeCredentials")),
    ];
    if length(get(detail, "credentials")) > 0 {
        let rows: Vec<Vec<String>> =
            items(get(detail, "credentials")).iter().map(|one| vec![cell(one, "id"), cell(one, "status"), ago(one, "createdAt")]).collect();
        lines.push(format!("\nCredentials:\n{}", table(&["ID", "STATUS", "CREATED"], &rows)));
    }
    if length(get(detail, "audit")) > 0 {
        let rows: Vec<Vec<String>> =
            items(get(detail, "audit")).iter().take(10).map(|one| vec![ago(one, "at"), cell(one, "action"), or_empty(one, "target")]).collect();
        lines.push(format!("\nRecent access history:\n{}", table(&["WHEN", "ACTION", "TARGET"], &rows)));
    }
    lines.join("\n")
}

fn external_detail(context: &mut Context) -> Result<i32> {
    let who = one(context, AGENT)?;
    let detail = context.call("team.external.detail", [json!(who)])?;
    context.print_with(&detail, detail_text);
    Ok(Exit::OK)
}

fn external_invite(context: &mut Context) -> Result<i32> {
    let mut input = Map::new();
    if let Some(role) = given(context, "role") {
        input.insert("roleId".to_owned(), json!(role));
    }
    if let Some(note) = given(context, "note") {
        input.insert("note".to_owned(), json!(note));
    }
    let days = given(context, "days").map(str::to_owned);
    let minutes = given(context, "minutes").map(str::to_owned);
    if days.is_some() && minutes.is_some() {
        return Err(usage("Give either --days or --minutes, not both."));
    }
    let whole = |word: &str, from: f64, to: f64| {
        let number = js::to_number(&json!(word));
        (number.is_finite() && number.fract() == 0.0 && (from..=to).contains(&number)).then_some(number)
    };
    if let Some(days) = days {
        let days = whole(&days, 1.0, 30.0).ok_or_else(|| usage("--days must be 1 to 30."))?;
        input.insert("ttlMs".to_owned(), bk_base::json::number(days * 86_400_000.0));
    } else if let Some(minutes) = minutes {
        let minutes = whole(&minutes, 10.0, 43_200.0).ok_or_else(|| usage("--minutes must be 10 to 43200."))?;
        input.insert("ttlMs".to_owned(), bk_base::json::number(minutes * 60_000.0));
    }
    let written = object_of(context, "overrides", "overrides")?;
    let flags = bot_overrides(context)?;
    if written.is_some() && flags.is_some() {
        return Err(usage("Use either --overrides/--file or --bot/--mode flags, not both."));
    }
    if let Some(overrides) = written.or(flags) {
        input.insert("overrides".to_owned(), overrides);
    }
    let setup = setup_of(context);
    if !setup.is_empty() {
        input.insert("setup".to_owned(), Value::Object(setup));
    }
    let created = save_private(context, "team.external.invite", Value::Object(input))?;
    let expires = if context.json { String::new() } else { jsv::iso(field(get(&created, "invitation"), "expiresAt"))? };
    context.print_with(&created, |created| {
        let invitation = get(created, "invitation");
        [
            format!("Invitation {} created (template: {}).", show(field(invitation, "id")), jsv::safe(field(invitation, "roleName"))),
            format!("Expires: {expires}"),
            "Pass the private file to botkins-inbox connect on standard input.".to_owned(),
        ]
        .join("\n")
    });
    Ok(Exit::OK)
}

/// Asks, then revokes or deletes the one thing the first word names.
fn take_away(context: &mut Context, method: &str, missing: &str, question: &str, done: impl FnOnce(&str, &Value) -> String) -> Result<i32> {
    let id = one(context, missing)?;
    if !confirm(context, &format!("{question} {id}?"))? {
        return Ok(Exit::FAILED);
    }
    let result = context.call(method, [json!(id), json!({"agreed": true})])?;
    context.print_with(&result, |result| done(&id, result));
    Ok(Exit::OK)
}

fn external_invite_revoke(context: &mut Context) -> Result<i32> {
    take_away(context, "team.external.inviteRevoke", "Give the invitation id.", "Revoke invitation", |id, _| format!("Revoked invitation {id}."))
}

fn external_roles_delete(context: &mut Context) -> Result<i32> {
    take_away(context, "team.external.rolesDelete", "Give a custom template name or id.", "Delete external template", |_, result| {
        format!("Deleted external template {}.", text(result, "id"))
    })
}

fn external_credential_revoke(context: &mut Context) -> Result<i32> {
    take_away(context, "team.external.credentialRevoke", "Give a credential id.", "Revoke credential", |id, _| format!("Revoked credential {id}."))
}

/// Makes a change to one agent and says what it is now.
fn changed(context: &mut Context, method: &str, args: [Value; 2], words: impl FnOnce(Option<&Value>) -> String) -> Result<i32> {
    let detail = context.call(method, args)?;
    context.print_with(&detail, |detail| words(get(detail, "principal")));
    Ok(Exit::OK)
}

fn external_role(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give <agent> <role>."));
    }
    let args = [json!(context.args[0]), json!(context.args[1])];
    changed(context, "team.external.setRole", args, |principal| {
        format!("{} now uses template {} ({}).", agent_name(principal), jsv::safe(field(principal, "roleName")), show(field(principal, "roleId")))
    })
}

fn external_access(context: &mut Context) -> Result<i32> {
    let who = one(context, AGENT)?;
    let written = object_of(context, "overrides", "overrides")?;
    let flags = bot_overrides(context)?;
    let Some(overrides) = written.or(flags) else {
        return Err(usage("Give --overrides <json>, --file <path>, or --mode/--bot/--grant/--deny-bot flags."));
    };
    changed(context, "team.external.setOverrides", [json!(who), overrides], |principal| {
        format!("Updated access for {}: {} bot(s) accessible.", agent_name(principal), show(field(principal, "botCount")))
    })
}

fn external_setup(context: &mut Context) -> Result<i32> {
    let who = one(context, AGENT)?;
    let setup = setup_of(context);
    if setup.is_empty() {
        return Err(usage("Give --client, --pickup, or --interval."));
    }
    changed(context, "team.external.setSetup", [json!(who), Value::Object(setup)], |principal| {
        let delivery = field(principal, "delivery");
        format!("Updated setup for {}: {} · {}.", agent_name(principal), show(field(delivery, "client")), show(field(delivery, "pickup")))
    })
}

fn external_revoke(context: &mut Context) -> Result<i32> {
    let who = one(context, AGENT)?;
    let detail = context.call("team.external.detail", [json!(who)])?;
    let principal = get(&detail, "principal");
    let name = agent_name(principal);
    if !confirm(context, &format!("Revoke {name}’s access? Past messages and audit history stay; reconnecting requires a new invitation."))? {
        return Ok(Exit::FAILED);
    }
    let id = field(principal, "id").cloned().unwrap_or(Value::Null);
    let shown = show(field(principal, "id"));
    let result = context.call("team.external.revoke", [id, json!({"agreed": true})])?;
    context.print(&result, format!("Revoked {name} ({}).", safe(&shown)));
    Ok(Exit::OK)
}

fn external_roles_save(context: &mut Context) -> Result<i32> {
    let name = given(context, "name").map(str::to_owned).ok_or_else(|| usage("Give --name <name>."))?;
    let policy = object_of(context, "policy", "policy")?.unwrap_or_else(|| json!({}));
    let mut data = Map::new();
    if let Some(id) = given(context, "id") {
        data.insert("id".to_owned(), json!(id));
    }
    data.insert("name".to_owned(), json!(name));
    data.insert("policy".to_owned(), policy);
    let saved = context.call("team.external.rolesSave", [Value::Object(data)])?;
    context.print_with(&saved, |saved| {
        let role = get(saved, "role");
        format!("Saved external template {} ({}).", jsv::safe(field(role, "name")), show(field(role, "id")))
    });
    Ok(Exit::OK)
}

fn issued(context: &mut Context, method: &str, missing: &str, verb: &str) -> Result<i32> {
    let id = one(context, missing)?;
    let result = save_private(context, method, json!(id))?;
    context.print_with(&result, |result| format!("{verb} {} for {}.", text(result, "credentialId"), text(result, "principalId")));
    Ok(Exit::OK)
}

fn external_credential_issue(context: &mut Context) -> Result<i32> {
    issued(context, "team.external.credentialIssue", AGENT, "Issued credential")
}

fn external_credential_rotate(context: &mut Context) -> Result<i32> {
    issued(context, "team.external.credentialRotate", "Give a credential id.", "Rotated to credential")
}

fn external_audit(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give at most one external agent name or id."));
    }
    let mut options = Map::new();
    if let Some(who) = context.args.first().filter(|who| !who.is_empty()) {
        options.insert("principalId".to_owned(), json!(who));
    }
    if let Some(limit) = given(context, "limit") {
        let limit = js::to_number(&json!(limit));
        if !(limit.is_finite() && limit.fract() == 0.0 && (1.0..=500.0).contains(&limit)) {
            return Err(usage("--limit must be 1 to 500."));
        }
        options.insert("limit".to_owned(), bk_base::json::number(limit));
    }
    let rows = context.call("team.external.audit", [Value::Object(options)])?;
    context.print_with(&rows, |rows| {
        let all = items(Some(rows));
        if all.is_empty() {
            return "No external agent access history yet.".to_owned();
        }
        let rows: Vec<Vec<String>> =
            all.iter().map(|one| vec![text(one, "seq"), ago(one, "at"), cell(one, "action"), or_empty(one, "principalId"), or_empty(one, "target")]).collect();
        table(&["SEQ", "WHEN", "ACTION", "AGENT", "TARGET"], &rows)
    });
    Ok(Exit::OK)
}
