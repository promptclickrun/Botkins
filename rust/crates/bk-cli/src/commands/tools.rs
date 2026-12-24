//! The commands of `desktop/cli/commands/tools.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::workspace::follow_sign_in,
    context::Context,
    input::{ask, confirm, file_text, secret},
    jsv::{self, field, get, items, show, show_or, yes},
    output::{CliError, Exit, Result, table, usage},
    paths,
    shared::{node_error, safe, shell_word, shown},
    terminal::Interrupt,
    text::has_unshown,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use bk_base::{Map, Value, js, json};
use regex::Regex;
use std::{
    path::{Path, PathBuf},
    sync::OnceLock,
};

/// The commands of `cli/commands/tools.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("tools", Node::group("Add, change and remove the tools (MCP servers) that bots can call", vec![
                ("list", Node::leaf("List the tools", "botkins tools list", tools_list)),
                ("catalog", Node::leaf("List the apps you can add without typing an address: sign in, a key, or one tap", "botkins tools catalog [--category <id>]", tools_catalog)
                    .options(vec![Opt::text("category", "id", "Only this category (research, notes, work, mail, money, code, data, design)")])),
                ("connect", Node::leaf("Add an app from the catalog, or give it a new key", "botkins tools connect <id> [--secrets <path>] [--yes] [--bot <name|id>]… [--all-bots]", tools_connect)
                    .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot."), Opt::flag("yes", "Don't ask first"), Opt::text("secrets", "path", "The keys as JSON, { \"key\": \"value\" }, from a file or - for standard input")])
                    .details("An app that signs in with a browser is added, then signed in with `botkins tools sign-in`. A key is asked for without showing it, or read with --secrets; it goes to the vault and is never printed. An app that is a program shows the exact line that will run and needs your yes (--yes with no terminal).")),
                ("mail", Node::leaf("Add or change a Himalaya Mail account (IMAP and SMTP)", "botkins tools mail <provider> <email> [--imap <host:port>] [--smtp <host:port>] [--label <name>] [--organize] [--send] [--shared] [--account <id>]", tools_mail)
                    .options(vec![Opt::text("imap", "host:port", "IMAP server, for the provider other"), Opt::text("smtp", "host:port", "SMTP server, for the provider other"), Opt::text("label", "name", "A name for the account, such as Work"), Opt::flag("organize", "Let bots flag, move, file and delete mail"), Opt::flag("send", "Let bots send mail as you, subject to your approval settings"), Opt::flag("shared", "The owner's account for everyone, not only you"), Opt::text("account", "id", "Change this account instead of adding one")])
                    .details("Providers: gmail, icloud, fastmail, yahoo, posteo, proton (Proton Bridge) and other. Bots only read mail unless you pass --organize or --send. The password is asked for without showing it and goes to the vault; when changing an account, press Enter to keep the saved one. Botkins downloads Himalaya 3.0.0 the first time and checks its checksum.")),
                ("forget", Node::leaf("Remove one app account", "botkins tools forget <account id> [--yes]", tools_forget)
                    .options(vec![Opt::flag("yes", "Don't ask first")])),
                ("show", Node::leaf("Show one tool: what it starts or reaches, and the names of its values", "botkins tools show <tool>", tools_show)),
                ("add", Node::leaf("Add a tool: a program this computer starts, or a web address", "botkins tools add <name> (--command <program> [--cwd <dir>] [--env <NAME>]… | --url <address> [--sse] [--header <NAME>]… [--client-id <id>] [--scope <text>] [--client-secret]) [--secrets <path>] [--yes] [--bot <name|id>]… [--all-bots] [-- <argument>…]", tools_add)
                    .options(vec![Opt::text("command", "program", "A program this computer starts (a local tool), such as npx"), Opt::text("cwd", "dir", "The folder the program starts in (a full path)"), Opt::many("env", "NAME", "An environment value the program gets. Only its name, such as API_KEY: the value comes from --secrets or a hidden question"), Opt::text("url", "address", "A web address (a remote tool), starting with https://"), Opt::flag("sse", "The web address speaks the older SSE form"), Opt::many("header", "NAME", "A header sent to the web address. Only its name, such as Authorization: the value comes from --secrets or a hidden question"), Opt::text("client-id", "id", "For a web address that signs in and does not let apps register themselves: the client ID"), Opt::text("scope", "text", "The sign-in's scopes, when the server needs them named"), Opt::flag("client-secret", "The client has a secret. Its value comes from --secrets or a hidden question"), Opt::text("secrets", "path", "A JSON file with the values: { \"env\": { NAME: value }, \"headers\": { NAME: value }, \"clientSecret\": value }. \"-\" reads standard input"), Opt::flag("yes", "Don't ask first"), Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot.")])
                    .details("The program's own arguments come last, after `--`, so that one may start with a dash: `botkins tools add files --bot Nova --command npx -- -y @example/files`. A value is never a word on the command line. Name each environment value or header (`--env API_KEY`), and give the values in a JSON file (`--secrets values.json`, or `--secrets -` for standard input), or type them when asked. A tool that is a program is shown before it is added, and needs your yes.")
                    .arguments(json!([{"name":"name","required":true},{"name":"argument","required":false,"many":true}]))),
                ("edit", Node::leaf("Change a tool", "botkins tools edit <tool> [--name <text>] [--command <program>] [--no-arguments] [--cwd <dir>] [--env <NAME>]… [--remove-env <NAME>]… [--url <address>] [--header <NAME>]… [--remove-header <NAME>]… [--client-id <id>] [--scope <text>] [--client-secret] [--no-sign-in] [--secrets <path>] [--yes] [-- <argument>…]", tools_edit)
                    .options(vec![Opt::text("name", "text", "A new name"), Opt::text("command", "program", "A program this computer starts (a local tool), such as npx"), Opt::text("cwd", "dir", "The folder the program starts in (a full path)"), Opt::many("env", "NAME", "An environment value the program gets. Only its name, such as API_KEY: the value comes from --secrets or a hidden question"), Opt::text("url", "address", "A web address (a remote tool), starting with https://"), Opt::many("header", "NAME", "A header sent to the web address. Only its name, such as Authorization: the value comes from --secrets or a hidden question"), Opt::text("client-id", "id", "For a web address that signs in and does not let apps register themselves: the client ID"), Opt::text("scope", "text", "The sign-in's scopes, when the server needs them named"), Opt::flag("client-secret", "The client has a secret. Its value comes from --secrets or a hidden question"), Opt::text("secrets", "path", "A JSON file with the values: { \"env\": { NAME: value }, \"headers\": { NAME: value }, \"clientSecret\": value }. \"-\" reads standard input"), Opt::flag("yes", "Don't ask first"), Opt::many("remove-env", "NAME", "Take an environment value away"), Opt::many("remove-header", "NAME", "Take a header away"), Opt::flag("no-sign-in", "The web address no longer signs in"), Opt::flag("no-arguments", "The program gets no arguments")])
                    .details("Only what you name changes; every other value stays as it is stored. Words after `--` replace all the program's arguments. When the program, its arguments or the web address change, the stored values must be given again: a value goes only where you sent it.")
                    .arguments(json!([{"name":"tool","required":true},{"name":"argument","required":false,"many":true}]))),
                ("remove", Node::leaf("Remove a tool, with its stored values and its sign-in", "botkins tools remove <tool> [--yes]", tools_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])),
                ("enable", Node::leaf("Turn a tool on for every bot that has it", "botkins tools enable <tool> [--yes]", tools_enable)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("A tool that is a program is shown before it is turned on, and needs your yes.")),
                ("disable", Node::leaf("Turn a tool off for every bot, and keep it", "botkins tools disable <tool>", tools_disable)),
                ("background-sync", Node::leaf("Allow or deny background reads for an MCP tool, Mac source, or Composio app", "botkins tools background-sync <target> <allow|deny> [--kind <mcp|mac|composio>]", tools_background_sync)
                    .options(vec![Opt::text("kind", "mcp|mac|composio", "Connector kind (default: mcp)")])
                    .details("Allow is the default. Deny keeps the connector available in interactive chats while blocking proactive sweeps, unattended routines, and upkeep passes from reading it.")),
                ("record-types", Node::leaf("Tell your bot what a connection is useful for", "botkins tools record-types <target> <types|auto|none> [--kind <mcp|mac|composio>]", tools_record_types)
                    .options(vec![Opt::text("kind", "mcp|mac|composio", "Connector kind (default: mcp)")])
                    .details("Give comma-separated hints, `none` to suggest caution, or `auto` to clear them. Hints don't change permissions.")),
                ("test", Node::leaf("Connect a tool once and list what it offers", "botkins tools test <tool> [--yes]", tools_test)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("A tool that is a program is started for this, as it is for a bot. One that is switched off is shown first and needs your yes, as `tools enable` does. The command ends with 1 when the tool did not connect.")),
                ("import", Node::leaf("Add the tools of a JSON file, such as another app's MCP settings", "botkins tools import <file> [--yes] [--bot <name|id>]… [--all-bots]", tools_import)
                    .options(vec![Opt::flag("yes", "Don't ask first"), Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot.")])
                    .details("The file is { \"mcpServers\": { \"name\": { \"command\": \"npx\", \"args\": [\"…\"] } } }, or the same under \"servers\". \"-\" reads standard input. Every tool of the file is shown before anything is added: a program with its line, its folder and the names of its environment values, a web address with the names of its headers. One yes adds what was shown. A tool whose name is taken is left out.")),
                ("sign-in", Node::leaf("Sign a tool on the web in, with a browser on any device", "botkins tools sign-in <tool> [--start | --finish | --cancel] [--no-input]", tools_sign_in)
                    .options(vec![Opt::flag("start", "With no terminal, step 1: print the page to open, and leave the sign-in open"), Opt::flag("finish", "With no terminal, step 2: read the address the browser was sent back to from standard input, and wait for the end"), Opt::flag("cancel", "End a sign-in that is open"), Opt::flag("no-input", "Never ask a question, even at a terminal. The plain form fails at once and names the two steps. --finish reads standard input only when it is not a terminal")])
                    .details("A tool on the web signs in through a browser, and this computer may have none. So the command prints a page. Open it on any device and sign in there.\nThe browser then goes to an address on this computer (it starts with http://127.0.0.1). On another device that page does not load, which is expected. Copy the whole address from the browser's address bar and paste it here. It is not shown when you paste it: it holds a code.\n\nWith no terminal (an agent, a script) the same has two steps:\n  --start     prints the page, and the start of the address to look for, and leaves the sign-in open (a second --start gives the same page again)\n  --finish    reads the pasted address from standard input, and waits for the end\nThe pasted address is never a word on the command line: it holds a code.\n--no-input is for an agent, or a script, that has a terminal it cannot type at: the command then never asks. The plain form fails at once and names the two steps. --finish reads the address from standard input when that is not a terminal, and fails at once when it is. A pipe that is never closed makes --finish wait.\n\nThe page that the command prints is the key to the sign-in: whoever opens it can sign in with their own account, and whoever gives the address that follows to --finish signs the tool in as that account. So open only a page from your own command's output. Paste only the address that your own browser was sent to. The host that the command names is the host of the first page only. Many sign-in pages send the browser on to another host, so the host is something to check, not a promise. Read which account the last lines name.\n\nWhat is accepted: only the address this sign-in named, with the mark (`state`) of this sign-in. The tool's sign-in server is checked by its name in the address (`iss`) when it gives one. The code in the address works one time, and only with a secret this computer made for this sign-in. A wrong `state`, another address or no code is turned away, and the sign-in stays open for the right one. An answer in which the server names itself wrongly (`iss`) ends the sign-in: start it again. The address and the code are never in the log.")),
                ("sign-out", Node::leaf("Forget a tool's sign-in", "botkins tools sign-out <tool> [--yes]", tools_sign_out)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("The sign-in is forgotten and cannot be got back: you sign in again with `botkins tools sign-in`. That asks first, and with no terminal it needs --yes.")),
                ("forget-approvals", Node::leaf("Forget saved tool approvals", "botkins tools forget-approvals [--chat <id>]", tools_forget_approvals)
                    .options(vec![Opt::text("chat", "id", "Only this chat's (every chat's without it)")])),
            ])
                .details("A tool you add is an MCP server: a program this computer starts, or a web address. Only the calling bot gets it by default. Repeat --bot for exactly those bots, or choose --all-bots. A human terminal must choose. Change access later with `botkins bots tools`.")),
        ("skills", Node::group("Add, change and remove skills: instructions a bot reads when a task needs them", vec![
                ("upload", Node::leaf("Upload Markdown or a skill archive", "botkins skills upload <file> [--yes] [--replace <name>]… [--bot <name|id>]… [--all-bots]", skills_upload)
                    .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot."), Opt::flag("yes", "Don't ask first"), Opt::many("replace", "name", "Confirm replacement of this existing skill with --yes. Repeat for each name.")])),
                ("list", Node::leaf("List the skills", "botkins skills list", skills_list)),
                ("show", Node::leaf("Show one skill, with its instructions when Botkins keeps it", "botkins skills show <skill>", skills_show)),
                ("add", Node::leaf("Add a skill that Botkins keeps", "botkins skills add <name> --description <text> (--instructions <text> | --instructions-file <path>) [--bot <name|id>]… [--all-bots]", skills_add)
                    .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot."), Opt::text("description", "text", "One line that says when a bot should use it"), Opt::text("instructions", "text", "What the bot should do"), Opt::text("instructions-file", "path", "Read the instructions from a file (\"-\" reads standard input)")])),
                ("add-script", Node::leaf("Add or change a script command: a slash command that runs a script with no model", "botkins skills add-script <name> --description <text> (--script <text> | --script-file <path>) [--hint <text>] [--options <json>] [--yes --revision <hash>]", skills_add_script)
                    .options(vec![Opt::text("description", "text", "One line that says what the command does (shown in the / menu)"), Opt::text("script", "text", "The script (up to 20,000 characters)"), Opt::text("script-file", "path", "Read the script from a file (\"-\" reads standard input)"), Opt::text("hint", "text", "What to type after the name, shown in the / menu (such as \"<now|at> <message>\")"), Opt::text("options", "json", "Subcommands for the / menu: a JSON list of {name, description, hint, options}, up to 3 levels (\"[]\" removes them)"), Opt::text("revision", "hash", "The revision of the script that was shown (printed with it); needed with --yes"), Opt::flag("yes", "Don't ask first")])
                    .details("A script command is a slash command that runs a script on this computer, with no model: type /<name> some words in any chat. The script runs in your login shell (PowerShell on Windows), in the chat's project folder or the bot's own folder, and has no time limit: Stop ends it. The words after the name are in $BOTKINS_ARGS and on standard input, never part of the command. Only a person adds one, so this shows the whole script and its revision first, on standard error, and asks (y/N at a terminal). With no terminal, run it once without --yes to read the script and its revision, show them to the person, and run it again with --yes --revision <the revision>: a yes is for that script only, and a changed script needs the new revision. A name that a script command has already is changed, and its old script is gone. No bot is offered it as a skill.")
                    .asks("--yes --revision")),
                ("edit", Node::leaf("Change a skill that Botkins keeps", "botkins skills edit <skill> [--name <text>] [--description <text>] [--instructions <text> | --instructions-file <path>]", skills_edit)
                    .options(vec![Opt::text("name", "text", "A new name"), Opt::text("description", "text", "One line that says when a bot should use it"), Opt::text("instructions", "text", "What the bot should do"), Opt::text("instructions-file", "path", "Read the instructions from a file (\"-\" reads standard input)")])),
                ("remove", Node::leaf("Remove a skill that Botkins keeps", "botkins skills remove <skill> [--yes]", skills_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])),
                ("enable", Node::leaf("Turn a skill on for every bot that has it", "botkins skills enable <skill>", skills_enable)),
                ("disable", Node::leaf("Turn a skill off for every bot, and keep it", "botkins skills disable <skill>", skills_disable)),
                ("folders", Node::leaf("List the linked folders of skills", "botkins skills folders", skills_folders)),
                ("add-folder", Node::leaf("Add a skill from its folder, or link a folder of skills", "botkins skills add-folder <path> [--bot <name|id>]… [--all-bots]", skills_add_folder)
                    .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot.")])
                    .details("The folder must be in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders` lists what can be chosen); on a server, copy it there first. A folder with a SKILL.md is copied into Botkins. A folder of such folders is linked and read where it is. A plugin folder is not taken here: it can run commands.")),
                ("remove-folder", Node::leaf("Stop reading a linked folder (the folder itself stays)", "botkins skills remove-folder <id>", skills_remove_folder)),
            ])
                .details("A skill is a folder with a SKILL.md: a name, one line that says when to use it, and instructions. Botkins keeps the ones you add here. A linked folder of skills stays where it is and is read from there.")),
        ("folders", Node::leaf("List the folders of this computer that can be chosen", "botkins folders [<path>]", folders)
                .details("The home folder and plugged-in disks, without hidden folders. Use a path from here for `botkins skills add-folder`.")),
    ]
}

/// The commands of `cli/commands/tools.mjs` (bot_tools).
pub fn bot_tools() -> Vec<(&'static str, Node)> {
    vec![
        ("tools", Node::group("Show or change which tools one bot has", vec![
                ("list", Node::leaf("List a bot's tool policy by family and tool", "botkins bots tools list <bot>", bot_tools_list)
                    .details("Shows each tool family and tool with its effective setting (always, deferred, or off), override source, and usage count.")),
                ("set", Node::leaf("Set a bot's policy for a tool family or individual tool", "botkins bots tools set <bot> <family|tool> <always|deferred|off>", tools_set)
                    .details("Applies always, deferred (On demand), off, or default (clears an override) to a whole tool family or a single tool for one bot. Enable active_work to see work labels on this computer and work_interject to send updates. Both default to off, require Teamwork and respect project access. A live update targets one running turn and never queues for later. Accepted does not mean read.")),
            ]).runs("botkins bots tools <bot> [--on <tool>]… [--off <tool>]…", tools)
                .options(vec![Opt::many("on", "name", "Give this bot the tool again"), Opt::many("off", "name", "Take the tool from this bot")])
                .details("Use --on or --off for this bot only. The tool must also be on in `botkins tools list`. Use `botkins bots tools list <bot>` and `botkins bots tools set <bot> <family|tool> <always|deferred|off>` for per-bot tool policy.")),
        ("skills", Node::leaf("Show or change which skills one bot has", "botkins bots skills <bot> [--on <skill>]… [--off <skill>]…", skills)
                .options(vec![Opt::many("on", "name", "Give this bot the skill again"), Opt::many("off", "name", "Take the skill from this bot")])),
        ("access", Node::leaf("Show or change which projects one bot may use", "botkins bots access <bot> [--all | --project <project>…| --none]", access)
                .options(vec![Opt::flag("all", "Every project, and each new one"), Opt::many("project", "name", "A project this bot may use, by its name or id. Give it again for each one; these replace the bot's list"), Opt::flag("none", "No project")])),
        ("menu", Node::leaf("List what a bot's chat offers: its commands, skills and tools", "botkins bots menu <bot> [--refresh]", menu)
                .options(vec![Opt::flag("refresh", "Ask the model's runtime again")])
                .details("What a person gets when they type \"/\" in a chat with this bot. It opens a session with the bot's model, so the provider must be signed in. Like each turn of the bot, that session starts the bot's tools that are programs and are on.")),
    ]
}

/// The most a skill file may be: three MiB, as the app's window holds to.
const MAX_UPLOAD: u64 = 3 * 1024 * 1024;

/// What a person is told about where a program is looked for.
const WHERE: &str = "The program is found on the PATH of the service, which may not be this terminal's. A folder that does not exist is left out.";

/// The form that a file of secrets has.
const SECRETS_FORM: &str = "{ \"env\": { \"NAME\": \"value\" }, \"headers\": { \"NAME\": \"value\" }, \"clientSecret\": \"value\" }";

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// A `Value` list of the strings given.
fn texts(list: &[String]) -> Value {
    json!(list)
}

/// The bots a new item is given to: "all", or what the service makes of the bots named (or of the calling bot).
pub fn install_targets(context: &Context) -> Result<Value> {
    let given = context.options.has("bot");
    let bots: Vec<&str> = context.options.many("bot");
    if context.flag("all-bots") {
        if given {
            return Err(usage("Give --bot or --all-bots, not both."));
        }
        return Ok(json!("all"));
    }
    let caller = context.env.get("BOTKINS_BOT_ID");
    let missing = if given {
        bots.is_empty() || bots.iter().any(|reference| js::trim(reference).is_empty())
    } else {
        caller.is_none_or(|caller| js::trim(caller).is_empty())
    };
    if missing {
        return Err(usage("Choose at least one bot with --bot <name|id> or use --all-bots. Only a calling bot can omit both."));
    }
    if given {
        context.call("install.targets", [json!({ "bots": bots })])
    } else {
        context.call("install.targets", [json!({ "caller": caller.unwrap_or_default() })])
    }
}

/// An updated command line can still be talking to an earlier running service: its skill metadata is made current
/// before either the table or the JSON formatter sees it.
fn skill_result(context: &Context, method: &str, args: Vec<Value>) -> Result<Value> {
    let value = context.call_with(method, args)?;
    let current = |skill: &Value| -> Value {
        if get(skill, "origin").and_then(Value::as_str) == Some("commander") {
            let mut changed = skill.as_object().cloned().unwrap_or_default();
            changed.insert("origin".to_owned(), json!("botkins"));
            Value::Object(changed)
        } else {
            skill.clone()
        }
    };
    match get(&value, "skills") {
        Some(Value::Array(skills)) => {
            let mut changed = value.as_object().cloned().unwrap_or_default();
            changed.insert("skills".to_owned(), Value::Array(skills.iter().map(current).collect()));
            Ok(Value::Object(changed))
        }
        _ => Ok(current(&value)),
    }
}

/// Imports what `send(replace)` brings, asking before an existing skill is replaced.
fn finish_import(context: &mut Context, send: &dyn Fn(&Context, Vec<Value>) -> Result<Value>) -> Result<()> {
    let mut result = send(context, Vec::new())?;
    let conflicts: Vec<Value> = items(get(&result, "conflicts")).to_vec();
    if !conflicts.is_empty() {
        let names = conflicts.iter().map(|name| safe(&show(Some(name)))).collect::<Vec<_>>().join(", ");
        if context.flag("yes") {
            let replace = context.options.many("replace");
            if !conflicts.iter().all(|name| name.as_str().is_some_and(|name| replace.contains(&name))) {
                return Err(usage(format!("Existing skills: {names}. Confirm each with --replace <name>.")));
            }
        }
        if confirm(context, &format!("Replace {names}?"))? {
            result = send(context, vec![Value::Array(conflicts)])?;
        }
    }
    let text = if jsv::length(get(&result, "conflicts")) > 0 {
        "Skills were not replaced.".to_owned()
    } else {
        format!("Added {}", items(get(&result, "added")).iter().map(|name| safe(&show(Some(name)))).collect::<Vec<_>>().join(", "))
    };
    context.print(&result, text);
    Ok(())
}

/// The names given with a flag. A word with a value in it is refused before any question, any echo and any save, and is
/// not repeated.
fn names_only(list: &[&str], pattern: &Regex, flag: &str, example: &str) -> Result<Vec<String>> {
    for name in list {
        if !pattern.is_match(name) {
            return Err(usage(format!(
                "{flag} takes a name only, such as {example}. The value is never a word on the command line: it comes from --secrets or the hidden question."
            )));
        }
    }
    Ok(list.iter().map(|name| (*name).to_owned()).collect())
}

fn env_names(context: &Context) -> Result<Vec<String>> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("a fixed pattern"));
    names_only(&context.options.many("env"), pattern, "--env", "API_KEY")
}

fn header_names(context: &Context) -> Result<Vec<String>> {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    let pattern = PATTERN.get_or_init(|| Regex::new(r"^[!#$%&'*+.^_`|~0-9A-Za-z-]+$").expect("a fixed pattern"));
    names_only(&context.options.many("header"), pattern, "--header", "Authorization")
}

/// The values of the names given with --env and --header, and of the client secret.
struct Secrets {
    env: Map,
    headers: Map,
    client_secret: Option<String>,
}

/// The values for the names given with --env and --header, and for the client secret when --client-secret is there. From
/// `--secrets` (a JSON file, or "-" for standard input). Without it, each one is asked for at the terminal and not shown.
/// With no terminal the command fails and names the flag. A file must be that object and hold a value for each name, and
/// for no other.
fn secrets(context: &mut Context, env: &[String], headers: &[String], client_secret: bool) -> Result<Secrets> {
    let wanted = env.len() + headers.len() + usize::from(client_secret);
    let mut given: Option<Value> = None;
    if let Some(path) = context.opt("secrets").map(str::to_owned) {
        let text = file_text(context, &path, "secrets file")?;
        let parsed = serde_json::from_str::<Value>(&text).ok();
        let map = |value: Option<&Value>| match value {
            None => true,
            Some(Value::Object(map)) => map.values().all(Value::is_string),
            Some(_) => false,
        };
        let valid = match &parsed {
            Some(Value::Object(all)) => {
                map(all.get("env"))
                    && map(all.get("headers"))
                    && all.get("clientSecret").is_none_or(Value::is_string)
                    && all.keys().all(|key| matches!(key.as_str(), "env" | "headers" | "clientSecret"))
            }
            _ => false,
        };
        if !valid {
            return Err(usage(format!("The secrets are not in the form {SECRETS_FORM}.")));
        }
        let all = parsed.unwrap_or(Value::Null);
        // A value that no option named would be dropped without a word. (Names are not secret; values are never said.)
        let keys = |name: &str| -> Vec<String> { get(&all, name).and_then(Value::as_object).map(|map| map.keys().cloned().collect()).unwrap_or_default() };
        let extra_secret = get(&all, "clientSecret").is_some() && !client_secret;
        let extra = keys("env").iter().filter(|name| !env.contains(name)).count()
            + keys("headers").iter().filter(|name| !headers.contains(name)).count()
            + usize::from(extra_secret);
        if extra > 0 {
            return Err(usage(format!(
                "The secrets hold {extra} value{} that this command did not name. Name each one with --env or --header{}, or take it out of the file.",
                if extra == 1 { "" } else { "s" },
                if extra_secret { ", and give --client-secret" } else { "" }
            )));
        }
        given = Some(all);
    } else if wanted > 0 && (!context.stdin.is_tty() || context.json) {
        let names: Vec<String> = env.iter().chain(headers.iter()).cloned().chain(client_secret.then(|| "the client secret".to_owned())).collect();
        return Err(usage(format!(
            "A value is needed for {}. Give them in a JSON file with --secrets <path>, or --secrets - to read it from standard input. A value is never a word on the command line.",
            names.join(", ")
        )));
    }
    let value = |context: &mut Context, kind: &str, name: Option<&str>, label: &str| -> Result<String> {
        if let Some(all) = &given {
            let found = if kind == "clientSecret" { get(all, "clientSecret") } else { get(all, kind).and_then(|map| name.and_then(|name| get(map, name))) };
            return match found.and_then(Value::as_str) {
                Some(text) if !text.is_empty() => Ok(text.to_owned()),
                _ => Err(CliError::new(format!("The secrets have no value for {label}."))),
            };
        }
        let typed = ask(context, &format!("Value for {label} (not shown): "), true)?;
        if typed.is_empty() {
            return Err(usage(format!("Nothing was entered for {label}.")));
        }
        Ok(typed)
    };
    let mut out = Secrets { env: Map::new(), headers: Map::new(), client_secret: None };
    for name in env {
        let text = value(context, "env", Some(name), name)?;
        out.env.insert(name.clone(), json!(text));
    }
    for name in headers {
        let text = value(context, "headers", Some(name), &format!("the header {name}"))?;
        out.headers.insert(name.clone(), json!(text));
    }
    if client_secret {
        out.client_secret = Some(value(context, "clientSecret", None, "the client secret")?);
    }
    Ok(out)
}

/// A program as a person must see it before it starts: its name, its line, its folder and the names of its environment values.
struct Program {
    name: String,
    runs: Vec<String>,
    cwd: String,
    env: Vec<String>,
}

impl Program {
    fn of(tool: &Value) -> Self {
        Self {
            name: show(get(tool, "name")),
            runs: items(get(tool, "runs")).iter().map(|word| show(Some(word))).collect(),
            cwd: get(tool, "cwd").filter(|cwd| yes(Some(cwd))).map_or_else(String::new, |cwd| show(Some(cwd))),
            env: items(get(tool, "env")).iter().map(|name| show(Some(name))).collect(),
        }
    }

    fn lines(&self) -> Vec<String> {
        let mut lines = vec![format!("  {}: {}", safe(&self.name), shown(&self.runs))];
        if !self.cwd.is_empty() {
            lines.push(format!("      in the folder {}", js::quoted(&safe(&self.cwd))));
        }
        if !self.env.is_empty() {
            lines.push(format!("      with the environment values {}", self.env.iter().map(|name| safe(name)).collect::<Vec<_>>().join(", ")));
        }
        lines
    }
}

/// Shows what a tool will start and asks. It is shown even with --yes and with --json, so it is in the caller's own record.
fn may_run(context: &mut Context, program: &Program) -> Result<bool> {
    context.err(&format!("This starts a program on this computer, as the user that runs Botkins:\n{}\n{WHERE}", program.lines().join("\n")));
    confirm(context, "Let Botkins start it?")
}

/// How an entry of the apps catalog signs in, in a word.
fn catalog_auth(entry: &Value) -> String {
    match get(entry, "auth").and_then(Value::as_str) {
        Some("none") => "none".to_owned(),
        Some("oauth") => "browser".to_owned(),
        Some("key") => "key".to_owned(),
        Some("mail") => "password".to_owned(),
        _ => jsv::cell(get(entry, "auth")),
    }
}

/// Where an entry of the apps catalog stands on this computer.
fn catalog_state(entry: &Value) -> &'static str {
    if !yes(get(entry, "added")) {
        "-"
    } else if !yes(get(entry, "enabled")) {
        "off"
    } else if get(entry, "signedIn") == Some(&json!(false)) {
        "needs sign-in"
    } else if get(entry, "keysSet") == Some(&json!(false)) {
        "needs a key"
    } else {
        "on"
    }
}

/// The keys an entry of the apps catalog takes, by the id of each: from --secrets (a JSON file, or "-" for standard input,
/// holding { "key": "value" }), or a hidden question for each at a terminal.
fn catalog_keys(context: &mut Context, entry: &Value) -> Result<Value> {
    let keys = items(get(entry, "keys"));
    if let Some(path) = context.opt("secrets").map(str::to_owned) {
        let text = file_text(context, &path, "secrets file")?;
        let given = serde_json::from_str::<Value>(&text).ok().filter(|given| given.as_object().is_some_and(|map| map.values().all(Value::is_string)));
        return given.ok_or_else(|| {
            let form = keys.iter().map(|key| format!("{}: \"value\"", js::quoted(&show(get(key, "id"))))).collect::<Vec<_>>().join(", ");
            usage(format!("The secrets are not in the form {{ {form} }}."))
        });
    }
    if !context.stdin.is_tty() || context.json {
        let labels = keys.iter().map(|key| show(get(key, "label"))).collect::<Vec<_>>().join(" and ");
        return Err(usage(format!(
            "{} needs its {labels}. Give them in a JSON file with --secrets <path>, or --secrets - to read it from standard input. A key is never a word on the command line.",
            show(get(entry, "name"))
        )));
    }
    let mut out = Map::new();
    for key in keys {
        let hint = if yes(get(key, "hint")) { format!(" ({})", safe(&show(get(key, "hint")))) } else { String::new() };
        let label = show(get(key, "label"));
        let typed = ask(context, &format!("{label} for {}{hint} (not shown): ", safe(&show(get(entry, "name")))), true)?;
        if typed.is_empty() {
            return Err(usage(format!("Nothing was entered for the {label}.")));
        }
        out.insert(show(get(key, "id")), json!(typed));
    }
    Ok(Value::Object(out))
}

/// ", on login.example.com" for a page's host, as safe text.
fn on_host(host: Option<&Value>) -> String {
    if yes(host) { format!(", on {}", safe(&show(host))) } else { String::new() }
}

/// The last lines of a sign-in that is done: the email that the sign-in server says the account has (in quotes, as it came: a
/// name or a user name is chosen by whoever owns the account, so it is never shown as the account), and whether it replaced one.
fn signed_in(done: &Value) -> String {
    let account = if yes(get(done, "account")) {
        format!("The sign-in server says that the account is \"{}\".", safe(&show(get(done, "account"))))
    } else {
        format!(
            "Botkins cannot tell which account this is. Check it at {}.",
            if yes(get(done, "host")) { safe(&show(get(done, "host"))) } else { "the sign-in server".to_owned() }
        )
    };
    let name = safe(&show(get(done, "name")));
    let last =
        if yes(get(done, "again")) { format!("Signed in to {name} again. This replaces the sign-in that was there.") } else { format!("{name} is signed in.") };
    format!("{account}\n{last}")
}

/// The words of a sign-in's options, for both commands that have one.
fn sign_in_word(calls: &str) -> &'static str {
    if calls.starts_with("plugins") { "plugin" } else { "tool" }
}

/// A tool's sign-in from a terminal, in its three forms (`--start`/`--finish`, the plain form at a terminal, `--cancel`).
/// The service's calls are `calls` ("tools.signIn" or "plugins.signIn") with `target` after the call's own words (the tool,
/// or the plugin and its tool); the session itself is read and typed to with the `tools.signIn` calls. `next(started)` is
/// the command for step 2, every word of it written for a shell. The pasted address is never a word on the command line.
pub fn sign_in_command(context: &mut Context, calls: &str, target: &[Value], next: &dyn Fn(&Value) -> String) -> Result<i32> {
    let (start, finish, cancel) = (context.flag("start"), context.flag("finish"), context.flag("cancel"));
    let no_input = context.flag("no-input");
    if [start, finish, cancel].iter().filter(|chosen| **chosen).count() > 1 {
        return Err(usage("Use one of --start, --finish and --cancel."));
    }
    let word = sign_in_word(calls);
    let call = |context: &Context, suffix: &str, extra: Vec<Value>| -> Result<Value> {
        let mut args = target.to_vec();
        args.extend(extra);
        context.call_with(&format!("{calls}.{suffix}"), args)
    };
    let kind = if calls.starts_with("plugins") { "plugins" } else { "tools" };
    if cancel {
        let done = call(context, "end", Vec::new())?;
        let name = safe(&show(get(&done, "name")));
        let text = if yes(get(&done, "cancelled")) {
            format!("The sign-in to {name} is ended.")
        } else if yes(get(&done, "finished")) {
            format!("The sign-in to {name} was done already, so it is not ended. The tool is signed in.")
        } else {
            format!("{name} has no open sign-in.")
        };
        context.print(&done, text);
        return Ok(Exit::OK);
    }
    if finish {
        // With --no-input a question is never asked: the address comes from standard input, which is not a terminal.
        if no_input && context.stdin.is_tty() {
            return Err(usage(format!(
                "With --no-input this step reads the address from standard input, and standard input is a terminal. Give the address on standard input, for example: botkins {kind} sign-in <{word}> --finish < address.txt"
            )));
        }
        // Ctrl-C and a hang-up end the sign-in: the command is not left to wait for an address that its person gave up on.
        let watch = Interrupt::watch();
        let stop = |context: &Context| {
            // Best effort: the sign-in may be over already.
            let _ = call(context, "end", Vec::new());
        };
        let address = match secret(context, "The address that your own browser was sent to, from a page that you opened from this output (not shown): ") {
            Ok(address) => address,
            Err(error) => {
                if watch.taken() || error.is("CANCELLED") {
                    stop(context);
                }
                if error.is("USAGE") {
                    return Err(usage("No address was given. Give the address the browser was sent back to on standard input."));
                }
                return Err(error);
            }
        };
        let done = match call(context, "answer", vec![json!(address)]) {
            Ok(done) => done,
            Err(error) => {
                if watch.taken() {
                    stop(context);
                }
                // The reason is the service's own sentence and never has the address.
                if error.is("BAD_ADDRESS") {
                    return Err(CliError::exit(
                        format!("{} The sign-in is still open: run --finish again with the right address.", error.message),
                        Exit::FAILED,
                        Some("BAD_ADDRESS"),
                    ));
                }
                if error.is("ANSWERED") {
                    let look = if calls.starts_with("plugins") {
                        format!("plugins show {}", shell_word(&show(target.first()), "<the plugin>"))
                    } else {
                        format!("tools show {}", shell_word(&show(target.first()), "<the tool>"))
                    };
                    return Err(CliError::exit(format!("{} Look at the result with `botkins {look}`.", error.message), Exit::FAILED, Some("ANSWERED")));
                }
                return Err(error);
            }
        };
        if watch.taken() {
            stop(context);
        }
        let mut shown_done = Map::new();
        shown_done.insert("done".to_owned(), json!(true));
        if let Value::Object(done) = &done {
            shown_done.extend(done.clone());
        }
        context.print(&Value::Object(shown_done), signed_in(&done));
        return Ok(Exit::OK);
    }
    if !start && (no_input || !context.stdin.is_tty() || context.json) {
        return Err(usage(
            "With no terminal this sign-in has two steps. Run it with --start: it prints the page to open, and leaves the sign-in open. Then run it with --finish: it reads the address the browser was sent back to from standard input.",
        ));
    }
    // `hold`: with --start nobody follows the sign-in. It stays open for --finish, and a second --start gets it again.
    let started = context.call_with(calls, target.iter().cloned().chain(start.then(|| json!({ "hold": true }))).collect())?;
    if !start {
        let intro = |page: &Value| format!("Sign in to {}{}.", safe(&show(get(&started, "name"))), on_host(get(page, "host")));
        let done = follow_sign_in(context, get(&started, "session").unwrap_or(&Value::Null), "tools.signIn", Some(&intro))?;
        let mut shown_done = Map::new();
        shown_done.insert("done".to_owned(), json!(true));
        let mut named = Map::new();
        named.insert("name".to_owned(), get(&started, "name").cloned().unwrap_or(Value::Null));
        if let Some(Value::Object(done)) = &done {
            shown_done.extend(done.clone());
            named.extend(done.clone());
        }
        context.print(&Value::Object(shown_done), signed_in(&Value::Object(named)));
        return Ok(Exit::OK);
    }
    // Step 1 only: wait for the page, say it, and leave the sign-in open for step 2.
    let mut after = json!(0);
    loop {
        let view = context.call("tools.signIn.read", [get(&started, "session").cloned().unwrap_or(Value::Null), after.clone()])?;
        after = get(&view, "next").cloned().unwrap_or(Value::Null);
        let events = items(get(&view, "events"));
        let about = || -> Map {
            started
                .as_object()
                .map(|map| map.iter().filter(|(key, _)| key.as_str() != "session").map(|(key, value)| (key.clone(), value.clone())).collect())
                .unwrap_or_default()
        };
        // A sign-in with a code (Microsoft Entra) has no second step: the person types the code on the page, and Botkins finishes by itself.
        if let Some(coded) = events.iter().find(|event| get(event, "type") == Some(&json!("code"))) {
            let mut shown_about = about();
            for (key, source) in [("open", "url"), ("code", "code"), ("host", "host")] {
                if let Some(value) = get(coded, source) {
                    shown_about.insert(key.to_owned(), value.clone());
                }
            }
            let text = [
                format!("Sign in to {}{}.", safe(&show(get(&started, "name"))), on_host(get(coded, "host"))),
                String::new(),
                "Open this page on any device:".to_owned(),
                String::new(),
                format!("    {}", safe(&show(get(coded, "url")))),
                String::new(),
                "and enter the code:".to_owned(),
                String::new(),
                format!("    {}", safe(&show(get(coded, "code")))),
                String::new(),
                format!("There is no second step: Botkins finishes the sign-in by itself once you are signed in there. Look at it with `botkins {kind} list`."),
            ]
            .join("\n");
            context.print(&Value::Object(shown_about), text);
            return Ok(Exit::OK);
        }
        if let Some(page) = events.iter().find(|event| get(event, "type") == Some(&json!("open"))) {
            let command = next(&started);
            let minutes = get(&started, "minutes");
            let left = format!("{}{}", show(minutes), if minutes == Some(&json!(1)) { " minute" } else { " minutes" });
            let mut shown_about = about();
            for (key, source) in [("open", "url"), ("back", "back"), ("host", "host")] {
                if let Some(value) = get(page, source) {
                    shown_about.insert(key.to_owned(), value.clone());
                }
            }
            shown_about.insert("next".to_owned(), json!(command));
            let mut lines: Vec<String> = Vec::new();
            if yes(get(&started, "already")) {
                let more = if minutes == Some(&json!(1)) { "1 more minute".to_owned() } else { format!("{} more minutes", show(minutes)) };
                lines.push(format!("This sign-in is already open. It stays open for {more}."));
                lines.push(String::new());
            }
            lines.extend([
                format!("Sign in to {}{}.", safe(&show(get(&started, "name"))), on_host(get(page, "host"))),
                String::new(),
                "Open this page on any device and sign in:".to_owned(),
                String::new(),
                format!("    {}", safe(&show(get(page, "url")))),
                String::new(),
                format!("The browser then goes to an address that starts with {}. On another device than this computer that page does not load, which is expected.", safe(&show(get(page, "back")))),
                format!("Copy the whole address from the browser's address bar, and give it to the second step in the next {left}. Give only the address that your own browser was sent to, from a page that you opened from this output:"),
                String::new(),
                format!("    {command}"),
                String::new(),
                "That step reads the address from standard input, or asks for it and does not show it.".to_owned(),
            ]);
            if ["<its id>", "<the tool>"].iter().any(|placeholder| command.contains(placeholder)) {
                lines.push(format!("A word of the second step has a character that cannot be written in a command, so it is a placeholder in angle brackets. Take the real word from `botkins {kind} list --json`."));
            }
            context.print(&Value::Object(shown_about), lines.join("\n"));
            return Ok(Exit::OK);
        }
        if yes(get(&view, "done")) {
            return Err(CliError::exit(
                get(&view, "error")
                    .filter(|error| !error.is_null())
                    .map_or_else(|| "The sign-in ended before it gave a page.".to_owned(), |error| show(Some(error))),
                Exit::FAILED,
                Some("SIGN_IN_FAILED"),
            ));
        }
    }
}

fn tool_line(tool: &Value) -> String {
    if get(tool, "kind") == Some(&json!("command")) {
        shown(&items(get(tool, "runs")).iter().map(|word| show(Some(word))).collect::<Vec<_>>())
    } else {
        safe(&show(get(tool, "url")))
    }
}

fn names_of(list: Option<&Value>) -> String {
    items(list).iter().map(|name| safe(&show(Some(name)))).collect::<Vec<_>>().join(", ")
}

fn tool_text(tool: &Value) -> String {
    let name = show(get(tool, "name"));
    let mut lines = vec![format!("{}{}   {}", safe(&name), if yes(get(tool, "enabled")) { "" } else { " (off)" }, show(get(tool, "id")))];
    let cwd = if yes(get(tool, "cwd")) { format!("   (in {})", js::quoted(&safe(&show(get(tool, "cwd"))))) } else { String::new() };
    lines.push(format!("{}{}{cwd}", if get(tool, "kind") == Some(&json!("command")) { "Starts: " } else { "Reaches: " }, tool_line(tool)));
    if get(tool, "backgroundSync") == Some(&json!("deny")) {
        lines.push("Background sync: deny".to_owned());
    }
    if jsv::length(get(tool, "env")) > 0 {
        lines.push(format!("Environment values: {}", names_of(get(tool, "env"))));
    }
    if jsv::length(get(tool, "headers")) > 0 {
        lines.push(format!("Headers: {}", names_of(get(tool, "headers"))));
    }
    if jsv::length(get(tool, "needs")) > 0 {
        lines.push(format!("Needs its value again: {}", names_of(get(tool, "needs"))));
    }
    if field(get(tool, "auth"), "type") == Some(&json!("oauth")) {
        let state = if yes(field(get(tool, "auth"), "signedIn")) {
            "signed in".to_owned()
        } else {
            format!(
                "not signed in. Sign it in with `botkins tools sign-in {}`.{}",
                shell_word(&name, "<the tool>"),
                if has_unshown(&name) {
                    " Take the tool's id from `botkins tools list --json`: its name has a character that cannot be written in a command."
                } else {
                    ""
                }
            )
        };
        lines.push(format!("Sign-in: {state}"));
    }
    lines.join("\n")
}

fn tools_list(context: &mut Context) -> Result<i32> {
    let list = context.call("tools.list", [])?;
    context.print_with(&list, |list| {
        let tools = items(Some(list));
        if tools.is_empty() {
            return "No tools yet. Add one with `botkins tools add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = tools
            .iter()
            .map(|tool| {
                let state = if yes(get(tool, "enabled")) { if jsv::length(get(tool, "needs")) > 0 { "needs a value" } else { "on" } } else { "off" };
                vec![jsv::cell(get(tool, "name")), jsv::cell(get(tool, "kind")), state.to_owned(), tool_line(tool), jsv::cell(get(tool, "id"))]
            })
            .collect();
        table(&["NAME", "KIND", "STATE", "STARTS OR REACHES", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn tools_catalog(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no words, only --category <id>."));
    }
    let catalog = context.call("mcpCatalog.list", [])?;
    let category = context.opt("category").filter(|category| !category.is_empty());
    let rows: Vec<Value> = items(get(&catalog, "entries"))
        .iter()
        .filter(|entry| category.is_none_or(|category| get(entry, "category").and_then(Value::as_str) == Some(category)))
        .cloned()
        .collect();
    context.print_with(&Value::Array(rows), |list| {
        let rows: Vec<Vec<String>> = items(Some(list))
            .iter()
            .map(|entry| {
                let runs = match get(entry, "transport").and_then(Value::as_str) {
                    Some("stdio") => jsv::cell(get(entry, "command")),
                    Some("program") => format!("himalaya {}", show(get(entry, "version"))),
                    _ if yes(get(entry, "local")) => "on this computer".to_owned(),
                    _ => "web".to_owned(),
                };
                vec![jsv::cell(get(entry, "id")), safe(&show(get(entry, "name"))), catalog_auth(entry), runs, catalog_state(entry).to_owned()]
            })
            .collect();
        format!("{}\nAdd one with `botkins tools connect <id>`.", table(&["ID", "NAME", "SIGN-IN", "RUNS", "STATE"], &rows))
    });
    Ok(Exit::OK)
}

fn tools_connect(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the app by its id from `botkins tools catalog`.")?;
    let catalog = context.call("mcpCatalog.list", [])?;
    let Some(entry) = items(get(&catalog, "entries")).iter().find(|item| get(item, "id").and_then(Value::as_str) == Some(id.as_str())).cloned() else {
        return Err(usage(format!("No app in the catalog has the id {}. See `botkins tools catalog`.", safe(&id))));
    };
    let added = yes(get(&entry, "added"));
    if added && (context.options.has("bot") || context.flag("all-bots")) {
        return Err(usage("This tool is already installed. Change access with `botkins bots tools`."));
    }
    let mut options = Map::new();
    if get(&entry, "transport") == Some(&json!("stdio")) {
        let command = show(get(&entry, "command"));
        let program = Program {
            name: show(get(&entry, "name")),
            runs: command.split(' ').map(str::to_owned).collect(),
            cwd: String::new(),
            env: items(get(&entry, "env")).iter().map(|name| show(Some(name))).collect(),
        };
        if !may_run(context, &program)? {
            context.note("Not added.");
            return Ok(Exit::FAILED);
        }
        options.insert("confirm".to_owned(), json!(command));
    }
    if !added {
        options.insert("bots".to_owned(), install_targets(context)?);
    }
    if yes(get(&entry, "commandChanged")) {
        context.note(&format!(
            "{} is moving to a newer version. A saved key only goes to the command it was saved for, so it needs its key again.",
            safe(&show(get(&entry, "name")))
        ));
    }
    if jsv::length(get(&entry, "keys")) > 0
        && (!added || get(&entry, "keysSet") == Some(&json!(false)) || yes(get(&entry, "commandChanged")) || context.opt("secrets").is_some())
    {
        options.insert("keys".to_owned(), catalog_keys(context, &entry)?);
    }
    let result = context.call("mcpCatalog.add", [json!(id), Value::Object(options)])?;
    let name = safe(&show(get(&entry, "name")));
    let text = if get(&result, "next") == Some(&json!("sign-in")) {
        format!("{name} is added. Sign it in next: botkins tools sign-in {}", shell_word(&show(get(&result, "serverId")), "<its id>"))
    } else {
        format!("{name} is added and on.")
    };
    context.print(&result, text);
    Ok(Exit::OK)
}

fn tools_mail(context: &mut Context) -> Result<i32> {
    let (provider, email) = (context.args.first().cloned(), context.args.get(1).cloned());
    let (Some(provider), Some(email)) = (provider.filter(|word| !word.is_empty()), email.filter(|word| !word.is_empty())) else {
        return Err(usage("Give the provider and the email address: botkins tools mail fastmail me@example.com"));
    };
    if context.args.len() > 2 {
        return Err(usage("Give the provider and the email address: botkins tools mail fastmail me@example.com"));
    }
    let account = context.opt("account").filter(|account| !account.is_empty()).map(str::to_owned);
    let typed =
        secret(context, &format!("Password or app password for {}{}: ", safe(&email), if account.is_some() { " (Enter keeps the saved one)" } else { "" }))?;
    let mut mail = Map::new();
    mail.insert("provider".to_owned(), json!(provider));
    mail.insert("email".to_owned(), json!(email));
    for name in ["imap", "smtp", "label"] {
        if let Some(value) = context.opt(name).filter(|value| !value.is_empty()) {
            mail.insert(name.to_owned(), json!(value));
        }
    }
    mail.insert("organize".to_owned(), json!(context.flag("organize")));
    mail.insert("send".to_owned(), json!(context.flag("send")));
    if let Some(account) = &account {
        mail.insert("serverId".to_owned(), json!(account));
    }
    let result = context.call(
        "mcpCatalog.addMail",
        [Value::Object(mail), if typed.is_empty() { Value::Null } else { json!(typed) }, json!({ "shared": context.flag("shared") })],
    )?;
    let text = format!(
        "{} is added. Bots may read{}{} its mail.",
        safe(&email),
        if context.flag("organize") { ", organize" } else { "" },
        if context.flag("send") { " and send" } else { "" }
    );
    context.print(&result, text);
    Ok(Exit::OK)
}

fn tools_forget(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the account by its id from `botkins tools catalog --json`.")?;
    if !confirm(context, "Remove this account and its saved keys and sign-in?")? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("mcpCatalog.removeAccount", [json!(id)])?;
    context.print(&result, "Removed.");
    Ok(Exit::OK)
}

fn tools_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let tool = context.call("tools.get", [json!(reference)])?;
    context.print_with(&tool, tool_text);
    Ok(Exit::OK)
}

fn tools_add(context: &mut Context) -> Result<i32> {
    let Some(name) = context.args.first().cloned() else {
        return Err(usage("Give the tool a name (letters, numbers, dashes or underscores)."));
    };
    let args: Vec<String> = context.args[1..].to_vec();
    let command = context.opt("command").map(str::to_owned);
    let url = context.opt("url").map(str::to_owned);
    if command.is_none() == url.is_none() {
        return Err(usage("Give --command <program> for a tool this computer starts, or --url <address> for one on the web."));
    }
    let env = env_names(context)?;
    let headers = header_names(context)?;
    let mut data = Map::new();
    if let Some(command) = &command {
        if !headers.is_empty() || context.flag("sse") || context.options.has("client-id") || context.options.has("scope") || context.flag("client-secret") {
            return Err(usage("--header, --sse, --client-id, --scope and --client-secret are for a web address."));
        }
        let line: Vec<String> = std::iter::once(command.clone()).chain(args.iter().cloned()).collect();
        let program = Program { name: name.clone(), runs: line, cwd: context.opt("cwd").unwrap_or_default().to_owned(), env: env.clone() };
        if !may_run(context, &program)? {
            return Ok(Exit::FAILED);
        }
        let bots = install_targets(context)?;
        let values = secrets(context, &env, &[], false)?;
        data.insert("name".to_owned(), json!(name));
        data.insert("bots".to_owned(), bots);
        data.insert("type".to_owned(), json!("stdio"));
        data.insert("command".to_owned(), json!(command));
        data.insert("args".to_owned(), texts(&args));
        if let Some(cwd) = context.opt("cwd") {
            data.insert("cwd".to_owned(), json!(cwd));
        }
        data.insert("env".to_owned(), Value::Object(values.env));
    } else {
        if !args.is_empty() || context.options.has("cwd") || !env.is_empty() {
            return Err(usage("--cwd, --env and the arguments after -- are for a program."));
        }
        if context.flag("client-secret") && !context.options.has("client-id") {
            return Err(usage("A client secret needs its client ID (--client-id)."));
        }
        let bots = install_targets(context)?;
        let values = secrets(context, &[], &headers, context.flag("client-secret"))?;
        let sign_in = context.options.has("client-id") || context.options.has("scope");
        data.insert("name".to_owned(), json!(name));
        data.insert("bots".to_owned(), bots);
        data.insert("type".to_owned(), json!(if context.flag("sse") { "sse" } else { "http" }));
        data.insert("url".to_owned(), json!(url));
        data.insert("headers".to_owned(), Value::Object(values.headers));
        if sign_in {
            let mut oauth = Map::new();
            if let Some(id) = context.opt("client-id") {
                oauth.insert("clientId".to_owned(), json!(id));
            }
            if let Some(scope) = context.opt("scope") {
                oauth.insert("scope".to_owned(), json!(scope));
            }
            if let Some(secret) = values.client_secret.filter(|secret| !secret.is_empty()) {
                oauth.insert("clientSecret".to_owned(), json!(secret));
            }
            data.insert("oauth".to_owned(), Value::Object(oauth));
        }
    }
    let tool = context.call("tools.add", [Value::Object(data), json!({ "agreed": command.is_some() })])?;
    let tool_name = show(get(&tool, "name"));
    let word = shell_word(&tool_name, "<the tool>");
    let note = if has_unshown(&tool_name) {
        " Take the tool's name from `botkins tools list --json`: it has a character that cannot be written in a command."
    } else {
        ""
    };
    context.print(
        &tool,
        format!(
            "Added {}. Use `botkins bots tools <bot> --off {word}` to turn it off for one bot. Try it with `botkins tools test {word}`.{note}",
            safe(&tool_name)
        ),
    );
    Ok(Exit::OK)
}

fn tools_edit(context: &mut Context) -> Result<i32> {
    let Some(reference) = context.args.first().cloned() else {
        return Err(usage("Name the tool (its name or id)."));
    };
    let args: Vec<String> = context.args[1..].to_vec();
    if !args.is_empty() && context.flag("no-arguments") {
        return Err(usage("Give the arguments after --, or --no-arguments, not both."));
    }
    let new_args: Option<Vec<String>> = if context.flag("no-arguments") {
        Some(Vec::new())
    } else if args.is_empty() {
        None
    } else {
        Some(args)
    };
    let before = context.call("tools.get", [json!(reference)])?;
    let local = get(&before, "kind") == Some(&json!("command"));
    let before_name = show(get(&before, "name"));
    let has_many = |name: &str| !context.options.many(name).is_empty();
    if local
        && (context.options.has("url")
            || has_many("header")
            || has_many("remove-header")
            || context.options.has("client-id")
            || context.options.has("scope")
            || context.flag("client-secret")
            || context.flag("no-sign-in"))
    {
        return Err(usage(format!("{before_name} is a program: --url, --header, --client-id, --scope and --client-secret are for a web address.")));
    }
    if !local && (context.options.has("command") || new_args.is_some() || context.options.has("cwd") || has_many("env") || has_many("remove-env")) {
        return Err(usage(format!("{before_name} is a web address: --command, --cwd, --env and the arguments after -- are for a program.")));
    }
    let env = env_names(context)?;
    let headers = header_names(context)?;
    let mut patch = Map::new();
    // The mark that the person said yes: it is set only after the question below (the service refuses without it).
    let mut agreed = false;
    if let Some(name) = context.opt("name") {
        patch.insert("name".to_owned(), json!(name));
    }
    if local {
        let command = context.opt("command").map(str::to_owned);
        let line: Vec<Value> =
            std::iter::once(command.clone().map_or_else(|| get(&before, "command").cloned().unwrap_or(Value::Null), |command| json!(command)))
                .chain(match &new_args {
                    Some(list) => list.iter().map(|word| json!(word)).collect::<Vec<_>>(),
                    None => items(get(&before, "args")).to_vec(),
                })
                .collect();
        let gone: Vec<String> = context.options.many("remove-env").iter().map(|name| (*name).to_owned()).collect();
        // Shown again, and asked again, whenever what will run is not what was shown before: another line, another folder, or
        // an environment value that is new, changed or taken away (NODE_OPTIONS, LD_PRELOAD and PATH change what a program
        // does as much as its line).
        let before_cwd = get(&before, "cwd").filter(|cwd| !cwd.is_null()).map_or_else(String::new, |cwd| show(Some(cwd)));
        let cwd_changed = context.opt("cwd").is_some_and(|cwd| cwd != before_cwd);
        if get(&before, "runs") != Some(&Value::Array(line.clone())) || cwd_changed || !env.is_empty() || !gone.is_empty() {
            agreed = true;
            let mut names: Vec<String> = Vec::new();
            for name in items(get(&before, "env")).iter().map(|name| show(Some(name))).filter(|name| !gone.contains(name)).chain(env.iter().cloned()) {
                if !names.contains(&name) {
                    names.push(name);
                }
            }
            let cwd = context.opt("cwd").map(str::to_owned).unwrap_or_else(|| show_or(get(&before, "cwd").filter(|cwd| !cwd.is_null()), ""));
            let program = Program {
                name: context.opt("name").map_or_else(|| before_name.clone(), str::to_owned),
                runs: line.iter().map(|word| show(Some(word))).collect(),
                cwd,
                env: names,
            };
            if !may_run(context, &program)? {
                return Ok(Exit::FAILED);
            }
        }
        if let Some(command) = &command {
            patch.insert("command".to_owned(), json!(command));
        }
        if let Some(list) = &new_args {
            patch.insert("args".to_owned(), texts(list));
        }
        if let Some(cwd) = context.opt("cwd") {
            patch.insert("cwd".to_owned(), json!(cwd));
        }
        let values = secrets(context, &env, &[], false)?;
        if !env.is_empty() || !gone.is_empty() {
            let mut changed = values.env;
            for name in &gone {
                changed.insert(name.clone(), json!(false));
            }
            patch.insert("env".to_owned(), Value::Object(changed));
        }
    } else {
        if let Some(url) = context.opt("url") {
            patch.insert("url".to_owned(), json!(url));
        }
        let values = secrets(context, &[], &headers, context.flag("client-secret"))?;
        let removed: Vec<String> = context.options.many("remove-header").iter().map(|name| (*name).to_owned()).collect();
        if !headers.is_empty() || !removed.is_empty() {
            let mut changed = values.headers;
            for name in &removed {
                changed.insert(name.clone(), json!(false));
            }
            patch.insert("headers".to_owned(), Value::Object(changed));
        }
        let secret = values.client_secret.filter(|secret| !secret.is_empty());
        if context.flag("no-sign-in") {
            patch.insert("oauth".to_owned(), Value::Null);
        } else if context.options.has("client-id") || context.options.has("scope") || secret.is_some() {
            let mut oauth = Map::new();
            if let Some(id) = context.opt("client-id") {
                oauth.insert("clientId".to_owned(), json!(id));
            }
            if let Some(scope) = context.opt("scope") {
                oauth.insert("scope".to_owned(), json!(scope));
            }
            if let Some(secret) = secret {
                oauth.insert("clientSecret".to_owned(), json!(secret));
            }
            patch.insert("oauth".to_owned(), Value::Object(oauth));
        }
    }
    if patch.is_empty() {
        return Err(usage("Say what to change. `botkins help tools edit` lists the options."));
    }
    let tool = context.call("tools.edit", [get(&before, "id").cloned().unwrap_or(Value::Null), Value::Object(patch), json!({ "agreed": agreed })])?;
    context.print(&tool, format!("Saved {}.", show(get(&tool, "name"))));
    Ok(Exit::OK)
}

fn tools_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let tool = context.call("tools.get", [json!(reference)])?;
    // What goes is shown even with --yes and with --json. Never a value.
    let mut lines = Vec::new();
    if jsv::length(get(&tool, "env")) > 0 {
        lines.push(format!("  Its stored environment values go: {}", names_of(get(&tool, "env"))));
    }
    if jsv::length(get(&tool, "headers")) > 0 {
        lines.push(format!("  Its stored headers go: {}", names_of(get(&tool, "headers"))));
    }
    if field(get(&tool, "auth"), "type") == Some(&json!("oauth")) {
        lines.push("  Its sign-in goes.".to_owned());
    }
    lines.push("  Every bot that has it loses it.".to_owned());
    let name = safe(&show(get(&tool, "name")));
    context.err(&format!("This removes the tool {name}.\n{}\nThese cannot be got back.", lines.join("\n")));
    if !confirm(context, &format!("Remove {name} with its stored values?"))? {
        context.note("Not removed.");
        return Ok(Exit::FAILED);
    }
    let gone = context.call("tools.remove", [get(&tool, "id").cloned().unwrap_or(Value::Null), json!({ "agreed": true })])?;
    context.print(&gone, format!("Removed {}.", safe(&show(get(&gone, "name")))));
    Ok(Exit::OK)
}

fn tools_enable(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let tool = context.call("tools.get", [json!(reference)])?;
    let asked = get(&tool, "kind") == Some(&json!("command")) && !yes(get(&tool, "enabled"));
    if asked && !may_run(context, &Program::of(&tool))? {
        return Ok(Exit::FAILED);
    }
    let now = context.call("tools.enable", [get(&tool, "id").cloned().unwrap_or(Value::Null), json!(true), json!({ "agreed": asked })])?;
    context.print(&now, format!("{} is on.", show(get(&now, "name"))));
    Ok(Exit::OK)
}

fn tools_disable(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let now = context.call("tools.enable", [json!(reference), json!(false)])?;
    context.print(&now, format!("{} is off.", show(get(&now, "name"))));
    Ok(Exit::OK)
}

fn tools_background_sync(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the target (tool name or id, imessage/mail, or Composio app slug) and allow or deny."));
    }
    let (id, setting) = (context.args[0].clone(), context.args[1].clone());
    let kind = context.opt("kind").unwrap_or("mcp").to_owned();
    if !["mcp", "mac", "composio"].contains(&kind.as_str()) {
        return Err(usage("--kind must be mcp, mac, or composio."));
    }
    if setting != "allow" && setting != "deny" {
        return Err(usage("Choose allow or deny."));
    }
    let done = context.call("tools.backgroundSync", [json!({ "kind": kind, "id": id, "setting": setting })])?;
    context.print(&done, format!("{} ({}) background sync: {}.", safe(&show(get(&done, "id"))), show(get(&done, "kind")), show(get(&done, "setting"))));
    Ok(Exit::OK)
}

fn tools_record_types(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the target (tool name or id, Mac source, or Composio app slug) and comma-separated record types, `none`, or `auto`."));
    }
    let (id, raw) = (context.args[0].clone(), context.args[1].clone());
    let kind = context.opt("kind").unwrap_or("mcp").to_owned();
    if !["mcp", "composio", "mac"].contains(&kind.as_str()) {
        return Err(usage("--kind must be mcp, mac or composio."));
    }
    let clean = js::trim(&raw).to_lowercase();
    let record_types = if clean == "auto" {
        Value::Null
    } else if clean == "none" {
        json!([])
    } else {
        json!(raw.split(',').map(|part| js::trim(part).to_owned()).collect::<Vec<_>>())
    };
    let done = context.call("tools.recordTypes", [json!({ "kind": kind, "id": id, "recordTypes": record_types })])?;
    let label = match get(&done, "recordTypes") {
        Some(Value::Null) => "auto".to_owned(),
        types if jsv::length(types) > 0 => jsv::join(items(types), ", "),
        _ => "none".to_owned(),
    };
    context.print(&done, format!("{} ({}) record types: {label}.", safe(&show(get(&done, "id"))), show(get(&done, "kind"))));
    Ok(Exit::OK)
}

fn tools_test(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let tool = context.call("tools.get", [json!(reference)])?;
    let mut agreed = false;
    if get(&tool, "kind") == Some(&json!("command")) {
        // One that is on was approved when it was added or switched on. One that is off was not, or not as it is now.
        if !yes(get(&tool, "enabled")) {
            if !may_run(context, &Program::of(&tool))? {
                return Ok(Exit::FAILED);
            }
            agreed = true;
        } else {
            context.err(&format!("Starting: {}", shown(&Program::of(&tool).runs)));
        }
    }
    let result = context.call("tools.test", [get(&tool, "id").cloned().unwrap_or(Value::Null), json!({ "agreed": agreed })])?;
    context.print_with(&result, |done| {
        let listed = items(get(done, "tools"));
        let tail = if listed.is_empty() {
            String::new()
        } else {
            format!("\n{}", listed.iter().map(|name| format!("  {}", safe(&show(Some(name))))).collect::<Vec<_>>().join("\n"))
        };
        format!("{}: {}{tail}", safe(&show(get(done, "name"))), show(get(done, "status")))
    });
    Ok(if get(&result, "status") == Some(&json!("connected")) { Exit::OK } else { Exit::FAILED })
}

/// The text of a file of tools with each folder that it gives beside itself made a full path, as the app's window does.
fn import_json(context: &Context, file: &str, text: String) -> String {
    if file == "-" {
        return text;
    }
    // Not JSON: the service says so, in the app's own words.
    let Ok(mut data) = serde_json::from_str::<Value>(&text) else { return text };
    let base = paths::resolve(Path::new(file), &context.cwd);
    let folder: PathBuf = base.parent().map(Path::to_path_buf).unwrap_or_else(|| PathBuf::from("/"));
    let list = ["mcpServers", "servers"].iter().find_map(|name| get(&data, name).filter(|list| !list.is_null()).map(|_| *name));
    let entries: Vec<&mut Value> = match list {
        Some(name) => match data.get_mut(name) {
            Some(Value::Object(map)) => map.values_mut().collect(),
            Some(Value::Array(list)) => list.iter_mut().collect(),
            _ => Vec::new(),
        },
        None => match &mut data {
            Value::Object(map) => map.values_mut().collect(),
            Value::Array(list) => list.iter_mut().collect(),
            _ => Vec::new(),
        },
    };
    for entry in entries {
        let Some(map) = entry.as_object_mut() else { continue };
        let key = ["workingDirectory", "cwd"]
            .into_iter()
            .find(|name| map.get(*name).and_then(Value::as_str).is_some_and(|path| !path.is_empty() && !Path::new(path).is_absolute()));
        if let Some(key) = key {
            let relative = map.get(key).and_then(Value::as_str).unwrap_or_default().to_owned();
            map.insert(key.to_owned(), json!(paths::resolve(Path::new(&relative), &folder).to_string_lossy()));
        }
    }
    js::stringify(&data)
}

fn tools_import(context: &mut Context) -> Result<i32> {
    let file = one(context, "Name the JSON file, or - for standard input.")?;
    let text = file_text(context, &file, "file")?;
    let json_text = import_json(context, &file, text);
    let found = context.call("tools.import.preview", [json!(json_text)])?;
    let fresh: Vec<&Value> = items(Some(&found)).iter().filter(|tool| !yes(get(tool, "exists"))).collect();
    let taken: Vec<String> = items(Some(&found)).iter().filter(|tool| yes(get(tool, "exists"))).map(|tool| safe(&show(get(tool, "name")))).collect();
    if fresh.is_empty() {
        context.print(&json!({ "added": [], "skipped": items(Some(&found)).iter().filter(|tool| yes(get(tool, "exists"))).map(|tool| tool.get("name").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>(), "starts": [] }), format!("Nothing to add: each name in the file is taken ({}).", taken.join(", ")));
        return Ok(Exit::OK);
    }
    let programs: Vec<&&Value> = fresh.iter().filter(|tool| get(tool, "kind") == Some(&json!("command"))).collect();
    let mut lines = vec![format!("This file adds {}:", if fresh.len() == 1 { "this tool".to_owned() } else { format!("these {} tools", fresh.len()) })];
    for tool in &fresh {
        if get(tool, "kind") == Some(&json!("command")) {
            lines.extend(Program::of(tool).lines());
        } else {
            lines.push(format!("  {}: reaches {}", safe(&show(get(tool, "name"))), safe(&show(get(tool, "url")))));
            if jsv::length(get(tool, "headers")) > 0 {
                lines.push(format!("      with the headers {}", names_of(get(tool, "headers"))));
            }
        }
    }
    if !programs.is_empty() {
        let who = if programs.len() == 1 { "One of them starts a program".to_owned() } else { format!("{} of them start programs", programs.len()) };
        lines.push(format!("{who} on this computer, as the user that runs Botkins. {WHERE}"));
    }
    if !taken.is_empty() {
        lines.push(format!("Left out, because the name is taken: {}.", taken.join(", ")));
    }
    context.err(&lines.join("\n"));
    let what = if fresh.len() == 1 { "it".to_owned() } else { format!("these {} tools", fresh.len()) };
    let start = if programs.is_empty() {
        String::new()
    } else {
        format!(" and let Botkins start {}", if programs.len() == 1 { "the program".to_owned() } else { format!("the {} programs", programs.len()) })
    };
    if !confirm(context, &format!("Add {what}{start}?"))? {
        return Ok(Exit::FAILED);
    }
    let bots = install_targets(context)?;
    let result = context.call("tools.import", [json!(json_text), json!({ "agreed": !programs.is_empty(), "bots": bots })])?;
    context.print_with(&result, |result| {
        let added = if jsv::length(get(result, "added")) > 0 { format!("Added {}.", names_of(get(result, "added"))) } else { "Nothing was added.".to_owned() };
        let left = if jsv::length(get(result, "skipped")) > 0 {
            format!(" Left out: {} (the name is taken, or the limit of 50 tools is reached).", names_of(get(result, "skipped")))
        } else {
            String::new()
        };
        format!("{added}{left}")
    });
    Ok(Exit::OK)
}

fn tools_sign_in(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    sign_in_command(context, "tools.signIn", &[json!(reference)], &|started| {
        format!("botkins tools sign-in --finish -- {}", shell_word(&show(get(started, "id")), "<its id>"))
    })
}

fn tools_sign_out(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the tool (its name or id).")?;
    let tool = context.call("tools.get", [json!(reference)])?;
    let name = safe(&show(get(&tool, "name")));
    context.err(&format!("This forgets the sign-in of the tool {name}. It cannot be got back: sign in again with `botkins tools sign-in`."));
    if !confirm(context, &format!("Sign out of {name}?"))? {
        context.note("Not signed out.");
        return Ok(Exit::FAILED);
    }
    let done = context.call("tools.signOut", [get(&tool, "id").cloned().unwrap_or(Value::Null), json!({ "agreed": true })])?;
    context.print(&done, format!("{} is signed out.", safe(&show(get(&done, "name")))));
    Ok(Exit::OK)
}

fn tools_forget_approvals(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("This command takes no words, only --chat <id>."));
    }
    let done = context.call("tools.forgetApprovals", [context.opt("chat").map_or(Value::Null, |chat| json!(chat))])?;
    context.print(&done, "Forgotten. Bots will ask again.");
    Ok(Exit::OK)
}

/// The lines of a text, split as /\r?\n/ splits it.
pub fn lines_of(text: &str) -> Vec<String> {
    let parts: Vec<&str> = text.split('\n').collect();
    let last = parts.len() - 1;
    parts.iter().enumerate().map(|(at, part)| if at < last { part.strip_suffix('\r').unwrap_or(part).to_owned() } else { (*part).to_owned() }).collect()
}

fn skills_upload(context: &mut Context) -> Result<i32> {
    let path = one(context, "Choose a .md or .zip file.")?;
    // The same file the app's window picks: its name and its bytes, as base64.
    let info = std::fs::metadata(&path).map_err(|error| CliError::new(node_error(&error, "stat", Some(&path))))?;
    if !info.is_file() || info.len() > MAX_UPLOAD {
        return Err(CliError::new("Choose a skill file of up to 3 MiB."));
    }
    let bytes = std::fs::read(&path).map_err(|error| CliError::new(node_error(&error, "open", Some(&path))))?;
    let filename = Path::new(&path).file_name().map_or_else(String::new, |name| name.to_string_lossy().into_owned());
    let data = STANDARD.encode(bytes);
    let bots = install_targets(context)?;
    finish_import(context, &|context, replace| {
        let replace = replace.into_iter().next().unwrap_or_else(|| json!([]));
        context.call("skills.upload", [json!({ "filename": filename, "data": data, "bots": bots, "replace": replace })])
    })?;
    Ok(Exit::OK)
}

fn skills_list(context: &mut Context) -> Result<i32> {
    let all = skill_result(context, "skills.list", Vec::new())?;
    context.print_with(&all, |all| {
        let skills = items(get(all, "skills"));
        if skills.is_empty() {
            return "No skills yet. Add one with `botkins skills add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = skills
            .iter()
            .map(|skill| {
                let from = if get(skill, "command") == Some(&json!("script")) {
                    "Botkins (script)".to_owned()
                } else if get(skill, "origin") == Some(&json!("botkins")) {
                    "Botkins".to_owned()
                } else {
                    jsv::cell(get(skill, "origin"))
                };
                let description = show(get(skill, "description"));
                let description = if js::len(&description) > 70 { format!("{}…", js::head(&description, 69)) } else { description };
                vec![jsv::cell(get(skill, "name")), (if yes(get(skill, "enabled")) { "on" } else { "off" }).to_owned(), from, description]
            })
            .collect();
        table(&["NAME", "STATE", "FROM", "DESCRIPTION"], &rows)
    });
    Ok(Exit::OK)
}

fn skills_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the skill.")?;
    let skill = skill_result(context, "skills.get", vec![json!(reference)])?;
    context.print_with(&skill, |skill| {
        let script = get(skill, "command") == Some(&json!("script"));
        let head =
            format!("{}{}{}", show(get(skill, "name")), if yes(get(skill, "enabled")) { "" } else { " (off)" }, if script { " (script command)" } else { "" });
        let body = if script && get(skill, "script").is_some() {
            let lines =
                lines_of(&show(get(skill, "script"))).iter().map(|line| format!("    {}", safe(&line.replace('\t', "    ")))).collect::<Vec<_>>().join("\n");
            format!("\nScript:\n{lines}")
        } else if get(skill, "instructions").is_some() {
            format!("\n{}", show(get(skill, "instructions")))
        } else {
            format!("\nIts instructions are in {}.", show(get(skill, "path")))
        };
        [head, show(get(skill, "description")), body].join("\n")
    });
    Ok(Exit::OK)
}

fn skills_add(context: &mut Context) -> Result<i32> {
    let name = one(context, "Give the skill a name (lowercase letters, numbers and dashes).")?;
    let Some(description) = context.opt("description").map(str::to_owned) else {
        return Err(usage("Give --description: one line that says when a bot should use the skill."));
    };
    if context.options.has("instructions") == context.options.has("instructions-file") {
        return Err(usage("Give --instructions or --instructions-file, one of them."));
    }
    let instructions = match context.opt("instructions") {
        Some(text) => text.to_owned(),
        None => {
            let path = context.opt("instructions-file").unwrap_or_default().to_owned();
            file_text(context, &path, "file")?
        }
    };
    let bots = install_targets(context)?;
    let skill = skill_result(context, "skills.save", vec![json!({ "name": name, "description": description, "instructions": instructions, "bots": bots })])?;
    let skill_name = show(get(&skill, "name"));
    let word = shell_word(&skill_name, "<the skill>");
    let note = if has_unshown(&skill_name) {
        " Take the skill's name from `botkins skills list --json`: it has a character that cannot be written in a command."
    } else {
        ""
    };
    context.print(&skill, format!("Added {}. Use `botkins bots skills <bot> --off {word}` to turn it off for one bot.{note}", safe(&skill_name)));
    Ok(Exit::OK)
}

fn skills_add_script(context: &mut Context) -> Result<i32> {
    let name = one(context, "Give the command a name (lowercase letters, numbers and dashes).")?;
    let Some(description) = context.opt("description").map(str::to_owned) else {
        return Err(usage("Give --description: one line that says what the command does."));
    };
    if context.options.has("script") == context.options.has("script-file") {
        return Err(usage("Give --script or --script-file, one of them."));
    }
    let script = match context.opt("script") {
        Some(text) => text.to_owned(),
        None => {
            let path = context.opt("script-file").unwrap_or_default().to_owned();
            file_text(context, &path, "script file")?
        }
    };
    if js::trim(&script).is_empty() {
        return Err(usage("The script is empty."));
    }
    // The computer cleans the fields and gives the revision that a yes names (and refuses a name that a model provider has).
    let mut options: Option<Value> = None;
    if let Some(text) = context.opt("options") {
        let parsed =
            serde_json::from_str::<Value>(text).map_err(|_| usage("--options is a JSON list, such as '[{\"name\":\"now\",\"description\":\"Send now\"}]'."))?;
        if !parsed.is_array() {
            return Err(usage("--options is a JSON list of subcommands."));
        }
        options = Some(parsed);
    }
    // With neither --hint nor --options, a command that is changed keeps the menu words it has.
    let mut request = Map::new();
    request.insert("name".to_owned(), json!(name));
    request.insert("description".to_owned(), json!(description));
    request.insert("script".to_owned(), json!(script));
    if let Some(hint) = context.opt("hint") {
        request.insert("hint".to_owned(), json!(hint));
    }
    if let Some(options) = options {
        request.insert("options".to_owned(), options);
    }
    let review = skill_result(context, "skills.review", vec![Value::Object(request)])?;
    let review_name = safe(&show(get(&review, "name")));
    let mut lines = vec![
        format!("{}{review_name}", if yes(get(&review, "existing")) { "This changes the script command /" } else { "This adds a script command: /" }),
        format!(
            "It runs this script on this computer, with your account's access, each time you type /{review_name} in a chat. No model reads it or runs it. It has no time limit; Stop ends it."
        ),
        format!("For: {}", safe(&show(get(&review, "description")))),
    ];
    if yes(get(&review, "hint")) {
        lines.push(format!("Typed as: /{review_name} {}", safe(&show(get(&review, "hint")))));
    }
    if jsv::length(get(&review, "options")) > 0 {
        lines.push(format!(
            "Subcommands: {}",
            items(get(&review, "options")).iter().map(|option| safe(&show(get(option, "name")))).collect::<Vec<_>>().join(", ")
        ));
    }
    lines.push("Script:".to_owned());
    lines.extend(lines_of(&show(get(&review, "script"))).iter().map(|line| format!("    {}", safe(&line.replace('\t', "    ")))));
    if jsv::length(get(&review, "alsoRunsOn")) > 0 {
        lines.push("Also runs on (saving this makes each of these run the script):".to_owned());
        lines.extend(items(get(&review, "alsoRunsOn")).iter().map(|line| format!("  - {}", show(Some(line)))));
    }
    let revision = show(get(&review, "revision"));
    lines.push(format!("Revision: {revision}"));
    context.err(&lines.join("\n"));
    let given = context.opt("revision").map(str::to_owned);
    if context.flag("yes") && given.is_none() {
        return Err(usage(format!("--yes needs --revision {revision}: the revision of the script that was shown. A yes is for that script only.")));
    }
    if given.as_ref().is_some_and(|given| *given != revision) {
        return Err(usage(format!("The revision is not the one of this script ({revision}). Show the person this script, and give its revision.")));
    }
    if !confirm(context, "Save this script command?")? {
        context.note("Nothing was saved.");
        return Ok(Exit::FAILED);
    }
    let mut save = Map::new();
    for key in ["name", "description", "script"] {
        save.insert(key.to_owned(), get(&review, key).cloned().unwrap_or(Value::Null));
    }
    if yes(get(&review, "hint")) {
        save.insert("hint".to_owned(), get(&review, "hint").cloned().unwrap_or(Value::Null));
    }
    if yes(get(&review, "options")) {
        save.insert("options".to_owned(), get(&review, "options").cloned().unwrap_or(Value::Null));
    }
    if yes(get(&review, "existing")) {
        save.insert("original".to_owned(), get(&review, "name").cloned().unwrap_or(Value::Null));
    }
    let skill = skill_result(
        context,
        "skills.saveScript",
        vec![Value::Object(save), json!({ "agreed": true, "revision": get(&review, "revision").cloned().unwrap_or(Value::Null) })],
    )?;
    context.print(&skill, format!("Saved /{}. Type it in any chat. No bot is offered it as a skill.", safe(&show(get(&skill, "name")))));
    Ok(Exit::OK)
}

fn skills_edit(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the skill.")?;
    if context.options.has("instructions") && context.options.has("instructions-file") {
        return Err(usage("Give --instructions or --instructions-file, not both."));
    }
    if !["name", "description", "instructions", "instructions-file"].iter().any(|name| context.options.has(name)) {
        return Err(usage("Say what to change: --name, --description, --instructions or --instructions-file."));
    }
    let before = skill_result(context, "skills.get", vec![json!(reference)])?;
    let before_name = show(get(&before, "name"));
    if get(&before, "command") == Some(&json!("script")) {
        return Err(CliError::new(format!(
            "{before_name} is a script command. Change it with `botkins skills add-script {}`, which shows the whole script first.",
            shell_word(&before_name, "<the command>")
        )));
    }
    if get(&before, "instructions").is_none() {
        return Err(CliError::new(format!("{before_name} is not a skill that Botkins keeps. Change it in its folder: {}", show(get(&before, "path")))));
    }
    let instructions = match (context.opt("instructions"), context.opt("instructions-file")) {
        (Some(text), _) => json!(text),
        (None, Some(path)) => {
            let path = path.to_owned();
            json!(file_text(context, &path, "file")?)
        }
        (None, None) => get(&before, "instructions").cloned().unwrap_or(Value::Null),
    };
    let save = json!({
        "original": get(&before, "name").cloned().unwrap_or(Value::Null),
        "name": context.opt("name").map_or_else(|| get(&before, "name").cloned().unwrap_or(Value::Null), |name| json!(name)),
        "description": context.opt("description").map_or_else(|| get(&before, "description").cloned().unwrap_or(Value::Null), |text| json!(text)),
        "instructions": instructions,
    });
    let skill = skill_result(context, "skills.save", vec![save])?;
    context.print(&skill, format!("Saved {}.", show(get(&skill, "name"))));
    Ok(Exit::OK)
}

fn skills_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the skill.")?;
    if !confirm(context, &format!("Remove the skill {reference}?"))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("skills.remove", [json!(reference)])?;
    context.print(&gone, format!("Removed {}.", show(get(&gone, "removed"))));
    Ok(Exit::OK)
}

fn skills_enable(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the skill.")?;
    let skill = skill_result(context, "skills.enable", vec![json!(reference), json!(true)])?;
    context.print(&skill, format!("{} is on.", show(get(&skill, "name"))));
    Ok(Exit::OK)
}

fn skills_disable(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the skill.")?;
    let skill = skill_result(context, "skills.enable", vec![json!(reference), json!(false)])?;
    context.print(&skill, format!("{} is off.", show(get(&skill, "name"))));
    Ok(Exit::OK)
}

fn skills_folders(context: &mut Context) -> Result<i32> {
    let all = skill_result(context, "skills.list", Vec::new())?;
    context.print_with(&all, |all| {
        let mut rows: Vec<Vec<String>> = items(get(all, "folders"))
            .iter()
            .map(|folder| {
                let count = if yes(get(folder, "missing")) { "missing".to_owned() } else { show(get(folder, "skills")) };
                vec![jsv::cell(get(folder, "id")), "skills".to_owned(), count, jsv::cell(get(folder, "path"))]
            })
            .collect();
        rows.extend(items(get(all, "plugins")).iter().map(|folder| {
            vec![
                jsv::cell(get(folder, "id")),
                "plugin".to_owned(),
                (if yes(get(folder, "missing")) { "missing" } else { "" }).to_owned(),
                jsv::cell(get(folder, "path")),
            ]
        }));
        if rows.is_empty() {
            "No folders are linked. Link one with `botkins skills add-folder <path>`.".to_owned()
        } else {
            table(&["ID", "KIND", "SKILLS", "PATH"], &rows)
        }
    });
    Ok(Exit::OK)
}

fn skills_add_folder(context: &mut Context) -> Result<i32> {
    let path = one(context, "Give the folder's path.")?;
    let full = paths::resolve(Path::new(&path), &context.cwd);
    let bots = install_targets(context)?;
    let added = context.call("skills.addFolder", [json!(full.to_string_lossy()), json!({ "bots": bots })])?;
    let name = show(get(&added, "name"));
    let text = match get(&added, "kind").and_then(Value::as_str) {
        Some("skill") => format!("Added the skill {name}."),
        Some("folder") => {
            let count = show(get(&added, "count"));
            format!("Linked {name} ({count} skill{}).", if get(&added, "count") == Some(&json!(1)) { "" } else { "s" })
        }
        _ => format!("Linked the plugin folder {name}."),
    };
    context.print(&added, text);
    Ok(Exit::OK)
}

fn skills_remove_folder(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the folder's id or its path (see `botkins skills folders`).")?;
    let gone = context.call("skills.removeFolder", [json!(id)])?;
    context.print(&gone, format!("No longer linked: {}", show(get(&gone, "path"))));
    Ok(Exit::OK)
}

fn folders(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give one folder's full path, or none for the home folder."));
    }
    let found = context.call("folders.list", [context.args.first().map_or(Value::Null, |path| json!(path))])?;
    context.print_with(&found, |found| {
        let mut lines = vec![show(get(found, "path"))];
        lines.extend(items(get(found, "folders")).iter().map(|folder| format!("  {}", show(get(folder, "name")))));
        if yes(get(found, "more")) {
            lines.push("  …".to_owned());
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn bot_tools_list(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let result = context.call("bots.toolPolicy.list", [json!(reference)])?;
    context.print_with(&result, |data| {
        let mut rows: Vec<Vec<String>> = Vec::new();
        for family in items(get(data, "families")) {
            for tool in items(get(family, "tools")) {
                rows.push(vec![
                    jsv::cell(get(family, "id")),
                    jsv::cell(get(tool, "name")),
                    jsv::cell(get(tool, "setting")),
                    jsv::cell(get(tool, "source")),
                    show_or(get(tool, "usageCount"), "0"),
                ]);
            }
        }
        if rows.is_empty() {
            return "No tools in the catalog yet.".to_owned();
        }
        let counts = [get(data, "totals"), get(data, "counts")]
            .into_iter()
            .flatten()
            .find(|counts| !counts.is_null())
            .cloned()
            .unwrap_or_else(|| json!({ "total": rows.len(), "always": 0, "deferred": 0, "off": 0 }));
        format!(
            "{}: {} tools ({} always, {} deferred, {} off)\n\n{}",
            show(get(data, "name")),
            show(get(&counts, "total")),
            show(get(&counts, "always")),
            show(get(&counts, "deferred")),
            show(get(&counts, "off")),
            table(&["FAMILY", "TOOL", "SETTING", "SOURCE", "USES"], &rows)
        )
    });
    Ok(Exit::OK)
}

fn tools_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give the bot, a family or tool name, and always, deferred, or off."));
    }
    let (reference, target, setting) = (context.args[0].clone(), context.args[1].clone(), context.args[2].clone());
    let clean = js::trim(&setting).to_lowercase();
    if !["always", "deferred", "off", "default"].contains(&clean.as_str()) {
        return Err(usage("Choose always, deferred, off, or default."));
    }
    let result = context.call("bots.toolPolicy.set", [json!(reference), json!(target), json!(clean)])?;
    context.print_with(&result, |data| {
        let counts = get(data, "counts").cloned().unwrap_or_else(|| json!({ "always": 0, "deferred": 0, "off": 0 }));
        format!(
            "{}: {} -> {} ({} always, {} deferred, {} off)",
            show(get(data, "name")),
            show(get(data, "target")),
            show(get(data, "setting")),
            show(get(&counts, "always")),
            show(get(&counts, "deferred")),
            show(get(&counts, "off"))
        )
    });
    Ok(Exit::OK)
}

fn tools(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let (on, off) = (context.options.has("on"), context.options.has("off"));
    let now = if on || off {
        let mut change = Map::new();
        if on {
            change.insert("toolsOn".to_owned(), json!(context.options.many("on")));
        }
        if off {
            change.insert("toolsOff".to_owned(), json!(context.options.many("off")));
        }
        context.call("bots.tools.set", [json!(reference), Value::Object(change)])?
    } else {
        context.call("bots.tools", [json!(reference)])?
    };
    context.print_with(&now, |bot| {
        let tools = items(get(bot, "tools"));
        if tools.is_empty() {
            return "No tools yet. Add one with `botkins tools add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = tools
            .iter()
            .map(|tool| {
                vec![
                    jsv::cell(get(tool, "name")),
                    (if yes(get(tool, "on")) { "on" } else { "off" }).to_owned(),
                    (if yes(get(tool, "enabled")) { "on" } else { "off" }).to_owned(),
                ]
            })
            .collect();
        table(&["TOOL", &format!("FOR {}", show(get(bot, "name")).to_uppercase()), "WORKSPACE"], &rows)
    });
    Ok(Exit::OK)
}

fn skills(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let (on, off) = (context.options.has("on"), context.options.has("off"));
    let now = if on || off {
        let mut change = Map::new();
        if on {
            change.insert("skillsOn".to_owned(), json!(context.options.many("on")));
        }
        if off {
            change.insert("skillsOff".to_owned(), json!(context.options.many("off")));
        }
        context.call("bots.tools.set", [json!(reference), Value::Object(change)])?
    } else {
        context.call("bots.tools", [json!(reference)])?
    };
    context.print_with(&now, |bot| {
        let skills = items(get(bot, "skills"));
        if skills.is_empty() {
            return "No skills yet. Add one with `botkins skills add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = skills
            .iter()
            .map(|skill| {
                let workspace = if yes(get(skill, "bundled")) {
                    "bot template"
                } else if yes(get(skill, "enabled")) {
                    "on"
                } else {
                    "off"
                };
                vec![jsv::cell(get(skill, "name")), (if yes(get(skill, "on")) { "on" } else { "off" }).to_owned(), workspace.to_owned()]
            })
            .collect();
        table(&["SKILL", &format!("FOR {}", show(get(bot, "name")).to_uppercase()), "WORKSPACE"], &rows)
    });
    Ok(Exit::OK)
}

fn access(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let projects: Vec<&str> = context.options.many("project");
    let ways = [context.flag("all"), !projects.is_empty(), context.flag("none")].iter().filter(|way| **way).count();
    if ways > 1 {
        return Err(usage("Give --all, or --project for each project, or --none: one of them."));
    }
    let now = if ways > 0 {
        let change = if context.flag("all") { json!({ "all": true }) } else { json!({ "projects": projects }) };
        context.call("bots.access.set", [json!(reference), change])?
    } else {
        context.call("bots.access", [json!(reference)])?
    };
    context.print_with(&now, |bot| {
        let list = if yes(get(bot, "all")) {
            "every project".to_owned()
        } else if jsv::length(get(bot, "projects")) > 0 {
            items(get(bot, "projects")).iter().map(|project| show(get(project, "name"))).collect::<Vec<_>>().join(", ")
        } else {
            "no project".to_owned()
        };
        let note = if yes(get(bot, "everyBot")) && !yes(get(bot, "all")) {
            " (Preferences give every bot every project now, so this list waits until that is turned off.)"
        } else {
            ""
        };
        format!("{} may use {list}.{note}", show(get(bot, "name")))
    });
    Ok(Exit::OK)
}

fn menu(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let menu = context.call("bots.menu", [json!(reference), json!(context.flag("refresh"))])?;
    context.print_with(&menu, |menu| {
        let rows: Vec<Vec<String>> = items(get(menu, "choices"))
            .iter()
            .map(|choice| {
                vec![
                    format!("/{}", show(get(choice, "command"))),
                    show_or(get(choice, "kind"), ""),
                    show_or(get(choice, "source"), ""),
                    js::head(&show_or(get(choice, "description"), ""), 60).to_owned(),
                ]
            })
            .collect();
        let servers: Vec<String> =
            items(get(menu, "servers")).iter().map(|server| format!("  {}: {}", show(get(server, "name")), show_or(get(server, "status"), ""))).collect();
        let mut lines = vec![if rows.is_empty() { "Nothing is offered.".to_owned() } else { table(&["COMMAND", "KIND", "FROM", "WHAT"], &rows) }];
        if !servers.is_empty() {
            lines.push(String::new());
            lines.push("Tools:".to_owned());
            lines.extend(servers);
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}
