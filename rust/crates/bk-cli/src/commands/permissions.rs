//! The commands of `desktop/cli/commands/permissions.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::confirm,
    jsv::{self, at, cell, get, items, safe, show, show_or},
    output::{Result, ago_now, table, usage},
    text::shown_text,
};
use bk_base::{Map, Value, json};

/// The commands of `cli/commands/permissions.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("permissions", Node::group("Manage routine/Space connector scopes, standing recipient approvals, and active verification codes", vec![
                ("show", Node::leaf("Show grouped permissions summary counts (Bots, Routines, Spaces, Recipients, Codes)", "botkins permissions show", permissions_show)),
                ("routines", Node::leaf("List routine connector scopes, or inspect one routine", "botkins permissions routines [routine-id]", permissions_routines)),
                ("routine-set", Node::leaf("Set a routine's connector scope (inherit, off, read, write; narrowing-only at dispatch)", "botkins permissions routine-set <routine-id> <connector> <inherit|off|read|write>", permissions_routine_set)),
                ("spaces", Node::leaf("List Space connector scopes, or inspect one Space", "botkins permissions spaces [space-id]", permissions_spaces)),
                ("space-set", Node::leaf("Set a Space's connector scope (inherit, off, read, write; narrowing-only at dispatch)", "botkins permissions space-set <space-id> <connector> <inherit|off|read|write>", permissions_space_set)),
                ("recipients", Node::leaf("List standing per-recipient approvals", "botkins permissions recipients [--bot <id>] [--channel <email|imessage>]", permissions_recipients)
                    .options(vec![Opt::text("bot", "id", "Filter by bot id"), Opt::text("channel", "channel", "Filter by channel (email or imessage)")])),
                ("recipient-revoke", Node::leaf("Revoke one standing per-recipient approval immediately", "botkins permissions recipient-revoke <grant-id> [--yes]", permissions_recipient_revoke)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
                ("recipient-audit", Node::leaf("Show recent outbound recipient approval audit entries (no message content)", "botkins permissions recipient-audit [--bot <id>] [--limit <n>]", permissions_recipient_audit)
                    .options(vec![Opt::text("bot", "id", "Filter by bot id"), Opt::text("limit", "n", "Maximum rows to show")])),
                ("codes", Node::leaf("List active in-memory verification code handles (metadata only, never digits)", "botkins permissions codes", permissions_codes)),
                ("code-revoke", Node::leaf("Immediately discard an active in-memory verification code handle", "botkins permissions code-revoke <handle-id> [--yes]", permissions_code_revoke)
                    .options(vec![Opt::flag("yes", "Do not ask first")])),
            ])
                .details("Inspect grouped permissions counts, narrow per-routine and per-Space connector scopes (inherit, off, read, write), revoke per-recipient standing approvals, and discard active in-memory verification code handles. Never prints secrets or code digits.")),
    ]
}

/// The calls of this area hand the service their arguments as one list (`client.call(name, [a, b])`), and it reads them so.
fn ids(context: &Context) -> Vec<Value> {
    context.args.first().map(|id| vec![json!(id)]).unwrap_or_default()
}

fn permissions_show(context: &mut Context) -> Result<i32> {
    let overview = context.call("permissions.overview", [])?;
    context.print_with(&overview, |o| {
        let count = |section: &str, key: &str| show_or(at(o, &[section, key]), "0");
        table(
            &["SECTION", "COUNT", "DETAIL"],
            &[
                vec![
                    "Bots".to_owned(),
                    count("bots", "count"),
                    if jsv::yes(at(o, &["bots", "allProjects"])) { "All bots can use every project" } else { "Per-bot project access" }.to_owned(),
                ],
                vec!["Routines".to_owned(), count("routines", "count"), format!("{} with connector overrides", count("routines", "scopedCount"))],
                vec!["Spaces".to_owned(), count("spaces", "count"), format!("{} with connector overrides", count("spaces", "scopedCount"))],
                vec!["Recipients".to_owned(), count("recipients", "count"), "Standing outbound approvals".to_owned()],
                vec!["Codes".to_owned(), count("codes", "count"), "Active in-memory OTP handles".to_owned()],
            ],
        )
    });
    Ok(0)
}

fn permissions_routines(context: &mut Context) -> Result<i32> {
    let id = context.args.first().cloned();
    let data = context.call("permissions.routines", [Value::Array(ids(context))])?;
    context.print_with(&data, |data| {
        if id.is_some() {
            let rows: Vec<Vec<String>> =
                items(get(data, "connectors")).iter().map(|c| vec![cell(get(c, "id")), cell(get(c, "scope")), show_or(get(c, "maxLevel"), "write")]).collect();
            return table(&["CONNECTOR", "SCOPE", "BOT MAX"], &rows);
        }
        let rows = items(get(data, "routines"));
        if rows.is_empty() {
            return "No routines configured.".to_owned();
        }
        let cells: Vec<Vec<String>> =
            rows.iter().map(|r| vec![safe(get(r, "name")), safe(get(r, "botName")), show(get(r, "overrideCount")), cell(get(r, "id"))]).collect();
        table(&["ROUTINE", "BOT", "OVERRIDES", "ID"], &cells)
    });
    Ok(0)
}

fn permissions_routine_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give <routine-id> <connector> <inherit|off|read|write>."));
    }
    let (id, target, level) = (context.args[0].clone(), context.args[1].clone(), context.args[2].clone());
    let result = context.call("permissions.routine.set", [json!([id, target, level])])?;
    context.print_with(&result, |r| format!("Updated {} ({}): {target} -> {level}.", safe(get(r, "name")), show(get(r, "id"))));
    Ok(0)
}

fn permissions_spaces(context: &mut Context) -> Result<i32> {
    let id = context.args.first().cloned();
    let data = context.call("permissions.spaces", [Value::Array(ids(context))])?;
    context.print_with(&data, |data| {
        if id.is_some() {
            let rows: Vec<Vec<String>> = items(get(data, "connectors")).iter().map(|c| vec![cell(get(c, "id")), cell(get(c, "scope"))]).collect();
            return table(&["CONNECTOR", "SCOPE"], &rows);
        }
        let rows = items(get(data, "spaces"));
        if rows.is_empty() {
            return "No Spaces found.".to_owned();
        }
        let cells: Vec<Vec<String>> = rows.iter().map(|s| vec![safe(get(s, "name")), show(get(s, "overrideCount")), cell(get(s, "id"))]).collect();
        table(&["SPACE", "OVERRIDES", "ID"], &cells)
    });
    Ok(0)
}

fn permissions_space_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give <space-id> <connector> <inherit|off|read|write>."));
    }
    let (id, target, level) = (context.args[0].clone(), context.args[1].clone(), context.args[2].clone());
    let result = context.call("permissions.space.set", [json!([id, target, level])])?;
    context.print_with(&result, |s| format!("Updated {} ({}): {target} -> {level}.", safe(get(s, "name")), show(get(s, "id"))));
    Ok(0)
}

fn permissions_recipients(context: &mut Context) -> Result<i32> {
    let mut filter = Map::new();
    if let Some(bot) = context.opt("bot").filter(|bot| !bot.is_empty()) {
        filter.insert("botId".into(), json!(bot));
    }
    if let Some(channel) = context.opt("channel").filter(|channel| !channel.is_empty()) {
        filter.insert("channel".into(), json!(channel));
    }
    let rows = context.call("permissions.recipients.list", [json!([Value::Object(filter)])])?;
    context.print_with(&rows, |rows| {
        let list = rows.as_array().map_or(&[][..], Vec::as_slice);
        if list.is_empty() {
            return "No standing recipient approvals.".to_owned();
        }
        let cells: Vec<Vec<String>> = list
            .iter()
            .map(|g| {
                let bot = if jsv::yes(get(g, "botName")) { get(g, "botName") } else { get(g, "botId") };
                let last = if jsv::yes(get(g, "lastUsedAt")) { ago_now(get(g, "lastUsedAt").unwrap_or(&Value::Null)) } else { "never".to_owned() };
                vec![safe(bot), cell(get(g, "channel")), cell(get(g, "connector")), safe(get(g, "recipient")), last, cell(get(g, "id"))]
            })
            .collect();
        table(&["BOT", "CHANNEL", "CONNECTOR", "RECIPIENT", "LAST USED", "ID"], &cells)
    });
    Ok(0)
}

fn permissions_recipient_revoke(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the recipient grant id (see `botkins permissions recipients`)."));
    }
    let id = context.args[0].clone();
    let agreed = context.flag("yes") || confirm(context, &format!("Revoke standing recipient approval {id}?"))?;
    if !agreed {
        return Err(usage("Pass --yes to revoke without a prompt."));
    }
    let result = context.call("permissions.recipients.revoke", [json!([id, {"agreed": true}])])?;
    context.print_with(&result, |_| format!("Revoked recipient grant {id}."));
    Ok(0)
}

fn permissions_recipient_audit(context: &mut Context) -> Result<i32> {
    let mut filter = Map::new();
    if let Some(bot) = context.opt("bot").filter(|bot| !bot.is_empty()) {
        filter.insert("botId".into(), json!(bot));
    }
    if let Some(limit) = context.opt("limit").filter(|limit| !limit.is_empty()) {
        filter.insert("limit".into(), bk_base::json::number(bk_base::js::parse_number(limit)));
    }
    let rows = context.call("permissions.recipients.audit", [json!([Value::Object(filter)])])?;
    context.print_with(&rows, |rows| {
        let list = rows.as_array().map_or(&[][..], Vec::as_slice);
        if list.is_empty() {
            return "No recipient approval audit entries yet.".to_owned();
        }
        let cells: Vec<Vec<String>> = list
            .iter()
            .map(|r| {
                let bot = if jsv::yes(get(r, "botName")) { get(r, "botName") } else { get(r, "botId") };
                vec![ago_now(get(r, "at").unwrap_or(&Value::Null)), safe(bot), cell(get(r, "connector")), safe(get(r, "recipient")), cell(get(r, "outcome"))]
            })
            .collect();
        table(&["WHEN", "BOT", "CONNECTOR", "RECIPIENT", "OUTCOME"], &cells)
    });
    Ok(0)
}

fn permissions_codes(context: &mut Context) -> Result<i32> {
    let rows = context.call("permissions.codes.list", [])?;
    let mut failure = None;
    context.print_with(&rows, |rows| {
        let list = rows.as_array().map_or(&[][..], Vec::as_slice);
        if list.is_empty() {
            return "No active verification code handles.".to_owned();
        }
        let mut cells: Vec<Vec<String>> = Vec::new();
        for h in list {
            let expires = match jsv::iso(get(h, "expiresAt")) {
                Ok(text) => text,
                Err(error) => {
                    failure = Some(error);
                    return String::new();
                }
            };
            let sender = if jsv::yes(get(h, "sender")) { show(get(h, "sender")) } else { String::new() };
            let bot = if jsv::yes(get(h, "botName")) { get(h, "botName") } else { get(h, "botId") };
            cells.push(vec![safe(get(h, "origin")), cell(get(h, "source")), shown_text(&sender), safe(bot), expires, cell(get(h, "id"))]);
        }
        table(&["ORIGIN", "SOURCE", "SENDER", "BOT", "EXPIRES", "ID"], &cells)
    });
    failure.map_or(Ok(0), Err)
}

fn permissions_code_revoke(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give the verification code handle id (see `botkins permissions codes`)."));
    }
    let id = context.args[0].clone();
    let agreed = context.flag("yes") || confirm(context, &format!("Discard verification code handle {id}?"))?;
    if !agreed {
        return Err(usage("Pass --yes to discard without a prompt."));
    }
    let result = context.call("permissions.codes.revoke", [json!([id, {"agreed": true}])])?;
    context.print_with(&result, |_| format!("Discarded verification code handle {id}."));
    Ok(0)
}
