//! The commands of `desktop/cli/commands/hosts.mjs`.

use crate::tree::Node;
use crate::{
    context::Context,
    jsv::{field, get, items, plain, show, yes},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Value, js, json};

/// The commands of `cli/commands/hosts.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("hosts", Node::group("Operate bots across multiple connected computers in one unified view", vec![
                ("list", Node::leaf("Show connected computers and whether unified view is on", "botkins hosts list", list)),
                ("unified", Node::leaf("Turn unified multi-host view on or off", "botkins hosts unified <state>", unified)
                    .details("Give `on` to bring bots, chats and approvals from all included computers into one view, or `off` to return to a single computer.")),
                ("include", Node::leaf("Include or exclude a paired computer from unified view", "botkins hosts include <host> <state>", include)
                    .details("Give the computer's name or id from `botkins hosts list`, followed by `on` or `off`.")),
                ("rename", Node::leaf("Rename this host or a paired computer on every device", "botkins hosts rename <host> <name>", rename)
                    .details("Give `local` for this host, or a paired computer's name or id from `botkins hosts list`. An owner's computer on a current release takes the name itself, so every phone, computer and the profile directory show it; a team or an older computer is renamed here only.")),
                ("focus", Node::leaf("Focus on a single computer (or local) and leave unified view", "botkins hosts focus <host>", focus)
                    .details("Give `local` to focus on this computer, or a paired computer's name or id from `botkins hosts list`.")),
            ])
                .details("When unified view is on (`botkins hosts unified on`), bots, chats, pending approvals and runs from this computer and every included paired computer appear together without switching hosts.")),
    ]
}

fn on_off(word: &str, what: &str) -> Result<bool> {
    match js::trim(word).to_lowercase().as_str() {
        "on" | "true" | "yes" => Ok(true),
        "off" | "false" | "no" => Ok(false),
        _ => Err(usage(format!("Give on or off for {what}."))),
    }
}

/// The view and the paired computers, as a person reads them.
fn format_hosts(status: &Value) -> String {
    let mode = if yes(get(status, "unified")) {
        "Unified view (all included computers together)".to_owned()
    } else if yes(get(status, "unifiedEnabled")) {
        "Unified view enabled (no paired computers included)".to_owned()
    } else if yes(get(status, "using")) {
        format!("Focused on {}", plain(field(get(status, "using"), "name")))
    } else {
        format!("Focused on {} (local)", plain(get(status, "localName")))
    };
    let mut lines = vec![format!("View: {mode}")];
    let hosts = items(get(status, "hosts"));
    if hosts.is_empty() {
        lines.push("No paired computers yet. Pair another host in the app or via `botkins profile`.".to_owned());
        return lines.join("\n");
    }
    let rows: Vec<Vec<String>> = hosts
        .iter()
        .map(|host| {
            vec![
                format!("{}{}", plain(get(host, "name")), if yes(get(host, "current")) { " (focused)" } else { "" }),
                if yes(get(host, "state")) { plain(get(host, "state")) } else { "idle".to_owned() },
                if get(host, "included") == Some(&Value::Bool(false)) { "no" } else { "yes" }.to_owned(),
                get(host, "bots").map_or_else(String::new, js::string),
                if yes(get(host, "requests")) { show(get(host, "requests")) } else { String::new() },
                plain(get(host, "id")),
            ]
        })
        .collect();
    lines.push(String::new());
    lines.push(table(&["NAME", "STATE", "IN UNIFIED", "BOTS", "WAITING", "ID"], &rows));
    lines.join("\n")
}

/// Prints the answer of a call that gives the computers back.
fn shown(context: &mut Context, answer: &Value) -> Result<i32> {
    if !context.json && answer.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'unified')"));
    }
    context.print_with(answer, format_hosts);
    Ok(Exit::OK)
}

fn list(context: &mut Context) -> Result<i32> {
    let answer = context.call("hosts.status", [])?;
    shown(context, &answer)
}

fn unified(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give on or off: `botkins hosts unified on` or `botkins hosts unified off`."));
    }
    let enabled = on_off(&context.args[0], "unified view")?;
    let answer = context.call("hosts.unified", [json!(enabled)])?;
    shown(context, &answer)
}

fn include(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the computer name or id and on/off: `botkins hosts include <host> on|off`."));
    }
    let host = context.args[0].clone();
    let included = on_off(&context.args[1], "include")?;
    let answer = context.call("hosts.include", [json!(host), json!(included)])?;
    shown(context, &answer)
}

fn rename(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the computer and its new name: `botkins hosts rename local \"Studio server\"`."));
    }
    let answer = context.call("hosts.rename", [json!(context.args[0]), json!(context.args[1])])?;
    if !context.json && answer.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'unified')"));
    }
    context.print_with(&answer, |status| {
        let note = if yes(get(status, "synced")) { "" } else { "\n\nThat computer can't take the name itself, so it is renamed on this host only." };
        format!("{}{note}", format_hosts(status))
    });
    Ok(Exit::OK)
}

fn focus(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Give `local` or a paired computer's name or id."));
    }
    let answer = context.call("hosts.focus", [json!(context.args[0])])?;
    shown(context, &answer)
}
