//! The commands of `desktop/cli/commands/profile.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, secret},
    jsv::{cell, field, get, items, length, plain, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::node_error,
};
use base64::Engine as _;
use bk_base::{Value, js, json};

/// The commands of `cli/commands/profile.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("profile", Node::group("Use a hosted Botkins profile across this computer and paired computers", vec![
                ("status", Node::leaf("Show the profile identity and public computer directory", "botkins profile status", status)),
                ("start", Node::leaf("Open the hosted profile page and show its matching code", "botkins profile start [--label <name>]", start)
                    .options(vec![Opt::text("label", "name", "The name of this device in the profile directory")])),
                ("finish", Node::leaf("Complete the saved browser profile attempt once", "botkins profile finish", finish)),
                ("refresh", Node::leaf("Refresh the profile directory and retry offline computer bindings", "botkins profile refresh", refresh)),
                ("update", Node::leaf("Update the signed-in profile name or avatar", "botkins profile update --name <name> [--avatar <emoji>]", update)
                    .options(vec![Opt::text("name", "name", "The name shown to other Botkins devices"), Opt::text("avatar", "emoji", "A small avatar emoji")])),
                ("disconnect", Node::leaf("Disconnect this local computer from the hosted profile", "botkins profile disconnect [--yes]", disconnect)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This removes only this computer from the profile directory. It does not sign out the account or delete local bots and chats.")),
                ("reconnect", Node::leaf("Reconnect this local computer to the hosted profile", "botkins profile reconnect", reconnect)),
                ("delete", Node::leaf("Delete the hosted profile account", "botkins profile delete [--yes]", delete)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("Deletion is permanent. It leaves this computer's local bots and chats in place and keeps unrelated manual pairings.")),
                ("sign-out", Node::leaf("Sign out of the profile on this host", "botkins profile sign-out [--yes]", sign_out)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("Signing out drops this host's account-bound profile session. It does not delete your local bots or chats, but this host no longer shares the profile directory until you sign in again.")),
                ("opt-out", Node::leaf("Keep this host local-only and stop the migration prompt", "botkins profile opt-out [--yes]", opt_out)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("Local-only mode keeps this host's bots and chats here. It does not carry your profile identity, computer directory or continuity to another Botkins host. You can re-enter from `botkins profile start` at any time.")),
                ("devices", Node::group("Approve or revoke trusted profile devices", vec![
                    ("approve", Node::leaf("Approve a pending device with its short code", "botkins profile devices approve <device>", approve)),
                    ("revoke", Node::leaf("Revoke an installed profile device", "botkins profile devices revoke <device> [--yes]", revoke)
                        .options(vec![Opt::flag("yes", "Do not ask first")])),
                ])),
                ("picture", Node::group("Set or clear your own picture, which your team sees beside your messages", vec![
                    ("set", Node::leaf("Use a square JPEG or PNG file as your picture", "botkins profile picture set <file>", picture_set)),
                    ("clear", Node::leaf("Take your picture away, so people see your initial", "botkins profile picture clear", picture_clear)),
                ])
                    .details("The picture is kept on this computer's team, not in the hosted profile. The command line does not resize pictures: give a square JPEG or PNG from 32 to 512 pixels wide (256 is best) of at most 72 KB, the size that fits the 96 KB limit once encoded. The desktop app and the phone crop and resize any picture for you.")),
                ("computers", Node::group("List profile computers and connect one with a new Link key", vec![
                    ("list", Node::leaf("List computers in the profile directory", "botkins profile computers list", computers_list)),
                    ("connect", Node::leaf("Connect a listed profile computer", "botkins profile computers connect <server>", computers_connect)),
                ])),
            ])
                .details("A profile keeps your identity and the computers you choose in the hosted Botkins directory. The session stays sealed on this host; it is never printed. The browser page is HTTPS and shows a short code to match here. Sign out removes this host's account-bound session and access until you sign in again.")),
    ]
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// A line that a person has to read before they answer; a program that reads the output gets none.
fn warn(context: &mut Context, line: &str) {
    if !context.json {
        context.err(line);
    }
}

fn count(hosts: usize) -> String {
    format!("{hosts} computer{}", if hosts == 1 { "" } else { "s" })
}

/// `answer.hosts.length`, which throws when there is no list.
fn hosts_of(answer: &Value) -> Result<usize> {
    match get(answer, "hosts") {
        None => Err(CliError::new("Cannot read properties of undefined (reading 'length')")),
        Some(Value::Null) => Err(CliError::new("Cannot read properties of null (reading 'length')")),
        hosts => Ok(length(hosts)),
    }
}

/// A property of an answer that is nothing at all, as JavaScript says it.
fn of_nothing(value: &Value, key: &str) -> Result<()> {
    match value {
        Value::Null => Err(CliError::new(format!("Cannot read properties of null (reading '{key}')"))),
        _ => Ok(()),
    }
}

fn status(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.status", [])?;
    let text = if context.json {
        String::new()
    } else if !yes(get(&answer, "signedIn")) {
        if yes(get(&answer, "optedOut")) { "Profile is off on this host (local-only mode).".to_owned() } else { "No profile is signed in.".to_owned() }
    } else {
        let profile = get(&answer, "profile");
        let name = field(profile, "name").filter(|name| yes(Some(name))).map_or_else(|| "Profile".to_owned(), js::string);
        let email = field(profile, "email").filter(|email| yes(Some(email))).map_or_else(String::new, |email| format!(" <{}>", plain(Some(email))));
        format!("{name}{email} · {} listed.", count(hosts_of(&answer)?))
    };
    context.print(&answer, text);
    Ok(Exit::OK)
}

fn start(context: &mut Context) -> Result<i32> {
    let label = context.opt("label").map_or(Value::Null, |label| json!(label));
    let attempt = context.call("profile.start", [label])?;
    let public = if bk_base::json::truthy(&attempt) {
        json!({"id": plain(get(&attempt, "id")), "url": plain(get(&attempt, "url")), "code": plain(get(&attempt, "code")), "label": plain(get(&attempt, "label"))})
    } else {
        attempt
    };
    if !context.json {
        of_nothing(&public, "url")?;
    }
    let text = format!(
        "Open {} in a browser.\nMatch this code: {}\nThen return and run `botkins profile finish`.",
        plain(get(&public, "url")),
        plain(get(&public, "code"))
    );
    context.print(&public, text);
    Ok(Exit::OK)
}

fn finish(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.finish", [])?;
    let text = if bk_base::json::truthy(&answer) {
        let email = get(&answer, "email");
        let tail = if yes(email) { format!(" <{}>", plain(email)) } else { ".".to_owned() };
        format!("Signed in as {}{tail}", plain(get(&answer, "name")))
    } else {
        "The browser sign-in is not finished yet. Return to the profile page, then run this command again.".to_owned()
    };
    context.print(&answer, text);
    Ok(Exit::OK)
}

fn refresh(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.refresh", [])?;
    let text = if context.json {
        String::new()
    } else if yes(get(&answer, "signedIn")) {
        format!("Profile refreshed: {} listed.", count(hosts_of(&answer)?))
    } else {
        "No profile is signed in.".to_owned()
    };
    context.print(&answer, text);
    Ok(Exit::OK)
}

fn update(context: &mut Context) -> Result<i32> {
    let option = |name: &str| context.opt(name).map(|text| json!(text));
    let name = plain(option("name").as_ref());
    if name.is_empty() {
        return Err(usage("botkins profile update --name <name> [--avatar <emoji>]"));
    }
    let avatar = plain(option("avatar").as_ref());
    let answer = context.call("profile.update", [json!(name), json!(avatar)])?;
    let shown = field(get(&answer, "profile"), "name").filter(|name| yes(Some(name))).map_or_else(|| name.clone(), js::string);
    context.print(&answer, format!("Updated profile {}.", plain(Some(&json!(shown)))));
    Ok(Exit::OK)
}

fn disconnect(context: &mut Context) -> Result<i32> {
    warn(context, "This disconnects this computer from the hosted profile and removes its directory entry. The account stays signed in here.");
    if !confirm(context, "Disconnect this computer from the profile?")? {
        context.note("Still connected.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("profile.disconnect", [])?;
    context.print(&answer, "Disconnected this computer from the profile.");
    Ok(Exit::OK)
}

fn reconnect(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.reconnect", [])?;
    context.print(&answer, "Reconnected this computer to the profile.");
    Ok(Exit::OK)
}

fn delete(context: &mut Context) -> Result<i32> {
    warn(context, "This permanently deletes the hosted profile. Local bots and chats stay on this computer; other profile devices lose account access.");
    if !confirm(context, "Delete the hosted profile?")? {
        context.note("Profile not deleted.");
        return Ok(Exit::FAILED);
    }
    let email = secret(context, "Type the signed-in profile email (not shown): ")?;
    let answer = context.call("profile.deleteAccount", [json!(email)])?;
    context.print(&answer, "Deleted the hosted profile.");
    Ok(Exit::OK)
}

fn sign_out(context: &mut Context) -> Result<i32> {
    warn(
        context,
        "This signs out of the hosted profile on this host. Local bots and chats stay, but profile computers and devices are no longer available here until you sign in again.",
    );
    if !confirm(context, "Sign out of the profile?")? {
        context.note("Not signed out.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("profile.signOut", [])?;
    context.print(&answer, "Signed out of the profile on this host.");
    Ok(Exit::OK)
}

fn opt_out(context: &mut Context) -> Result<i32> {
    warn(
        context,
        "Local-only mode keeps this host's bots and chats here. You lose profile continuity and the shared computer directory until you sign in later.",
    );
    if !confirm(context, "Keep this host local-only?")? {
        context.note("Profile setup is still available.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("profile.optOut", [])?;
    context.print(&answer, "Profile is off on this host. You can run `botkins profile start` later.");
    Ok(Exit::OK)
}

fn approve(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the pending device id.")?;
    let code = secret(context, "Short code shown on that device (not shown): ")?;
    let answer = context.call("profile.approve", [json!(id), json!(code)])?;
    context.print(&answer, "Approved the profile device.");
    Ok(Exit::OK)
}

fn revoke(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the installed device id.")?;
    warn(context, "This revokes that profile device. It can no longer use the profile until it is trusted again.");
    if !confirm(context, "Revoke the profile device?")? {
        context.note("Not revoked.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("profile.revoke", [json!(id)])?;
    context.print(&answer, "Revoked the profile device.");
    Ok(Exit::OK)
}

fn picture_set(context: &mut Context) -> Result<i32> {
    let path = one(context, "Give the picture's file: a square JPEG or PNG, 32 to 512 pixels wide, at most 72 KB.")?;
    let bytes = std::fs::read(context.cwd.join(&path)).map_err(|error| {
        let why = if error.raw_os_error() == Some(libc::EISDIR) { node_error(&error, "read", None) } else { node_error(&error, "open", Some(&path)) };
        CliError::new(format!("The picture {} can't be read: {}", plain(Some(&json!(path))), plain(Some(&json!(why)))))
    })?;
    let kind = if bytes.first() == Some(&0x89) && bytes.get(1..4) == Some(b"PNG".as_slice()) {
        "png"
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        "jpeg"
    } else {
        return Err(CliError::new("Use a JPEG or PNG picture. This command does not convert other kinds."));
    };
    let url = format!("data:image/{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
    let answer = context.call("profile.picture", [json!(url)])?;
    context.print(&answer, "Your picture is set.");
    Ok(Exit::OK)
}

fn picture_clear(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.picture", [Value::Null])?;
    context.print(&answer, "Your picture is cleared.");
    Ok(Exit::OK)
}

fn computers_list(context: &mut Context) -> Result<i32> {
    let answer = context.call("profile.status", [])?;
    context.print_with(&answer, |answer| {
        let hosts = items(get(answer, "hosts"));
        if hosts.is_empty() {
            return "No profile computers are listed.".to_owned();
        }
        let rows: Vec<Vec<String>> =
            hosts.iter().map(|host| vec![plain(get(host, "name")), "listed (connect when needed)".to_owned(), cell(get(host, "serverId"))]).collect();
        table(&["NAME", "STATE", "SERVER ID"], &rows)
    });
    Ok(Exit::OK)
}

fn computers_connect(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the profile computer's server id.")?;
    let answer = context.call("profile.connect", [json!(id)])?;
    if !context.json {
        of_nothing(&answer, "name")?;
    }
    let text = format!("Connected to {}. Use it from the desktop switcher or `botkins status`.", plain(get(&answer, "name")));
    context.print(&answer, text);
    Ok(Exit::OK)
}
