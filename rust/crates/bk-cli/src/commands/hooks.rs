//! The commands of `desktop/cli/commands/hooks.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, read_all},
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::{read_text, safe, shell_word},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/hooks.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("hooks", Node::group("List, add and test hooks: your own shell commands that run at a chat's events", vec![
                ("list", Node::leaf("List the hooks on this computer", "botkins hooks list", hooks_list)),
                ("show", Node::leaf("Show one hook whole: its event, conditions, bots and the command that runs", "botkins hooks show <hook>", hooks_show)),
                ("add", Node::leaf("Add a hook: a shell command that runs at an event of a chat", "botkins hooks add --name <text> --event <event> (--command <text> | --command-file <path> | -) [--description <text>] [--tools <a,b>] [--files <patterns>] [--bot <bot>]… [--all-bots] [--timeout <sec>] [--off] [--yes]", hooks_add)
                    .options(vec![Opt::text("name", "text", "The hook's name (up to 80 characters)"), Opt::text("description", "text", "One line about what it does"), Opt::text("event", "event", "When it runs: sessionStart, userPromptSubmitted, preToolUse, postToolUse, postToolUseFailure, agentStop, subagentStart, subagentStop, sessionEnd, errorOccurred"), Opt::text("command", "text", "The shell command that runs (up to 4,000 characters)"), Opt::text("command-file", "path", "Read the command from a file. \"-\" reads standard input"), Opt::text("tools", "a,b", "For a tool event: only for these tools (names or patterns such as edit,write)"), Opt::text("files", "patterns", "For a tool event: only when the call names a file that matches, such as '*.ts,src/**'"), Opt::many("bot", "bot", "Only for this bot (its name or id). Give it again for each one"), Opt::flag("all-bots", "For every bot, also new ones (the usual way)"), Opt::text("timeout", "sec", "Stop the command after this many seconds, 0.25 to 30 (10)"), Opt::flag("off", "Save it switched off"), Opt::flag("yes", "Don't ask first. Give it only after the person saw the whole command")])
                    .details("The events: sessionStart, userPromptSubmitted, preToolUse, postToolUse, postToolUseFailure, agentStop, subagentStart, subagentStop, sessionEnd, errorOccurred. --tools and --files are only for the tool events (preToolUse, postToolUse, postToolUseFailure). The command runs in your shell, in the chat's folder, with your PATH and home folder and none of Botkins' own keys. It gets the event as JSON on standard input and can answer with a JSON object on standard output. The whole command is shown first, and you are asked; with no terminal it needs --yes. A bot cannot do this from the command line: its hook_add and hook_update tools ask the person. Without --bot it is for every bot.")
                    .arguments(json!([]))),
                ("edit", Node::leaf("Change a hook", "botkins hooks edit <hook> [--name <text>] [--description <text>] [--event <event>] [--command <text> | --command-file <path> | -] [--tools <a,b>] [--files <patterns>] [--bot <bot>]… [--all-bots] [--timeout <sec>] [--off] [--clear-conditions] [--yes]", hooks_edit)
                    .options(vec![Opt::text("name", "text", "The hook's name (up to 80 characters)"), Opt::text("description", "text", "One line about what it does"), Opt::text("event", "event", "When it runs: sessionStart, userPromptSubmitted, preToolUse, postToolUse, postToolUseFailure, agentStop, subagentStart, subagentStop, sessionEnd, errorOccurred"), Opt::text("command", "text", "The shell command that runs (up to 4,000 characters)"), Opt::text("command-file", "path", "Read the command from a file. \"-\" reads standard input"), Opt::text("tools", "a,b", "For a tool event: only for these tools (names or patterns such as edit,write)"), Opt::text("files", "patterns", "For a tool event: only when the call names a file that matches, such as '*.ts,src/**'"), Opt::many("bot", "bot", "Only for this bot (its name or id). Give it again for each one"), Opt::flag("all-bots", "For every bot, also new ones (the usual way)"), Opt::text("timeout", "sec", "Stop the command after this many seconds, 0.25 to 30 (10)"), Opt::flag("off", "Save it switched off"), Opt::flag("clear-conditions", "Take the tool and file conditions away"), Opt::flag("yes", "Don't ask first. Give it only after the person saw the whole command")])
                    .details("Only what you name changes. A change to what runs (the command, the event, the conditions, the time limit), more bots, or a hook that goes on shows the whole hook as it will be and asks. The events: sessionStart, userPromptSubmitted, preToolUse, postToolUse, postToolUseFailure, agentStop, subagentStart, subagentStop, sessionEnd, errorOccurred. --tools and --files are only for the tool events (preToolUse, postToolUse, postToolUseFailure). The command runs in your shell, in the chat's folder, with your PATH and home folder and none of Botkins' own keys. It gets the event as JSON on standard input and can answer with a JSON object on standard output. The whole command is shown first, and you are asked; with no terminal it needs --yes. A bot cannot do this from the command line: its hook_add and hook_update tools ask the person.")
                    .arguments(json!([{"name":"hook","required":true}]))),
                ("enable", Node::leaf("Switch a hook on", "botkins hooks enable <hook> [--yes]", hooks_enable)
                    .options(vec![Opt::flag("yes", "Don't ask first. Give it only after the person saw the whole command")])
                    .details("The hook is shown whole before it goes on, and you are asked; with no terminal it needs --yes.")),
                ("disable", Node::leaf("Switch a hook off, and keep it", "botkins hooks disable <hook>", hooks_disable)),
                ("remove", Node::leaf("Remove a hook with its run history", "botkins hooks remove <hook> [--yes]", hooks_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first. Give it only after the person saw the whole command")])
                    .details("This cannot be undone. A hook you only want to stop is switched off: `botkins hooks disable`.")),
                ("test", Node::leaf("Run a hook once now with a sample event of its kind", "botkins hooks test <hook> [--yes]", hooks_test)
                    .options(vec![Opt::flag("yes", "Don't ask first. Give it only after the person saw the whole command")])
                    .details("The command runs once on this computer, in the hook's own data folder, with a sample event; nothing goes to a chat. It is shown first and you are asked; with no terminal it needs --yes. The command ends with 1 when the hook did not run well.")),
                ("runs", Node::leaf("List a hook's latest runs: how each ended, and why one failed", "botkins hooks runs <hook> [--limit <n>]", hooks_runs)
                    .options(vec![Opt::text("limit", "n", "How many runs, 1 to 50 (50)")])
                    .details("Newest first. A failed run keeps the end of its error output, with secrets replaced by [redacted].")),
                ("market", Node::group("Look at and install hooks that a marketplace lists", vec![
                    ("show", Node::leaf("Show a marketplace's hook whole, with the token that installs exactly this", "botkins hooks market show <listing-id>", market_show)
                        .details("The listing id is name@marketplace, from `botkins marketplace list`. It prints the whole command and a token that `hooks market install --yes --token <token>` takes, for 10 minutes.")),
                    ("install", Node::leaf("Install a hook from a marketplace, for every bot or the ones you choose", "botkins hooks market install <listing-id> [--bot <bot>]… [--all-bots] [--off] [--revision <commit>] [--token <token>] [--yes]", market_install)
                        .options(vec![Opt::many("bot", "bot", "Only for this bot (its name or id). Give it again for each one"), Opt::flag("all-bots", "For every bot, also new ones (the usual way)"), Opt::flag("off", "Install it switched off"), Opt::text("revision", "commit", "At a terminal: the catalog commit that you looked at. The hook is refused when the catalog is another one now"), Opt::text("token", "token", "The token that `botkins hooks market show` printed: what you looked at. --yes needs it"), Opt::flag("yes", "Don't ask first. Needs --token")])
                        .details("At a terminal the whole command is shown and you are asked. A caller that cannot be asked looks first with `botkins hooks market show <listing-id>`, then gives `--yes --token <its token>`: what is installed is what was shown. `--yes` alone is refused, also at a terminal. Nothing runs when it is installed.")
                        .asks("--yes --token")),
                ])),
            ])
                .details("A hook runs a shell command on this computer at one event of a chat: before or after a tool runs, when a message is sent, when the bot finishes, and more. Make one with `hooks add`, try it with `hooks test`, and see why it failed with `hooks runs`.")),
    ]
}

const EVENTS: &str =
    "sessionStart, userPromptSubmitted, preToolUse, postToolUse, postToolUseFailure, agentStop, subagentStart, subagentStop, sessionEnd, errorOccurred";
const TOOL_EVENTS: [&str; 3] = ["preToolUse", "postToolUse", "postToolUseFailure"];
const HOOK: &str = "Name the hook (its id or name).";
const LISTING: &str = "Name the hook by its listing id (name@marketplace).";

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// `safe(value.key)`.
fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn value_of(value: &Value, key: &str) -> Value {
    get(value, key).cloned().unwrap_or(Value::Null)
}

fn word_of(hook: &Value) -> String {
    shell_word(&show(get(hook, "id")), "<its id>")
}

fn words(list: Option<&Value>) -> String {
    items(list).iter().map(|item| jsv::safe(Some(item))).collect::<Vec<_>>().join(", ")
}

/// A bot's shell is refused, with the tool that asks the person.
fn not_for_bots(context: &Context, tool: &str) -> Result<()> {
    // BOTKINS_BOT_ID is set by the Botkins harness; the launcher on every bot's PATH sets BOTKINS_BOT_SHELL on all of them.
    if context.env.get_nonempty("BOTKINS_BOT_ID").is_some() || context.env.get("BOTKINS_BOT_SHELL") == Some("1") {
        return Err(CliError::exit(
            format!(
                "A hook runs a shell command on this computer, so a bot does not do this from the command line. Use the {tool} tool: it shows the person the whole command and asks."
            ),
            Exit::FAILED,
            Some("NOT_FOR_BOTS"),
        ));
    }
    Ok(())
}

fn bots_line(hook: &Value) -> String {
    if get(hook, "bots") == Some(&json!("all")) {
        "every bot, also new ones".to_owned()
    } else if length(get(hook, "botNames")) > 0 {
        words(get(hook, "botNames"))
    } else {
        "no bot".to_owned()
    }
}

fn conditions_line(conditions: Option<&Value>) -> String {
    ["tools", "files"]
        .iter()
        .filter(|key| length(field(conditions, key)) > 0)
        .map(|key| format!("{key} {}", words(field(conditions, key))))
        .collect::<Vec<_>>()
        .join("; ")
}

/// The command whole, each line shown safely and indented.
fn command_lines(command: Option<&Value>, pad: &str) -> Vec<String> {
    show(command).split('\n').map(|line| format!("{pad}{}", safe(line.strip_suffix('\r').unwrap_or(line)))).collect()
}

fn state_of(hook: &Value) -> &'static str {
    if get(hook, "enabled") == Some(&Value::Bool(false)) { "off" } else { "on" }
}

fn outcome_of(run: &Value) -> String {
    match get(run, "outcome").and_then(Value::as_str) {
        Some("ok") => "ran".to_owned(),
        Some("failed") => "failed".to_owned(),
        Some("timedOut") => "timed out".to_owned(),
        Some("error") => "couldn't start".to_owned(),
        Some("skipped") => "skipped".to_owned(),
        _ => said(run, "outcome"),
    }
}

/// A hook whole, as `hooks show` prints it and as a review shows it before a yes.
fn hook_lines(hook: &Value) -> Vec<String> {
    let mut only = conditions_line(get(hook, "conditions"));
    if only.is_empty() {
        let tool = get(hook, "event").and_then(Value::as_str).is_some_and(|event| TOOL_EVENTS.contains(&event));
        only = format!("every {}", if tool { "tool call" } else { "time" });
    }
    let mut lines = vec![
        format!("Event: {}", said(hook, "event")),
        format!("Only for: {only}"),
        format!("Bots: {}", bots_line(hook)),
        format!("Time limit: {} s", show(get(hook, "timeoutSec"))),
        "Command (runs on this computer, as the user that runs Botkins, in the chat's folder):".to_owned(),
    ];
    lines.extend(command_lines(get(hook, "command"), "    "));
    lines
}

fn hook_text(hook: &Value) -> String {
    let mut lines = vec![format!("{}   {}", said(hook, "name"), show(get(hook, "id")))];
    if yes(get(hook, "description")) {
        lines.push(said(hook, "description"));
    }
    lines.push(format!("State: {}", state_of(hook)));
    if let Some(source) = get(hook, "source").filter(|source| yes(Some(source))) {
        lines.push(format!("From: {} {}", said(source, "listing"), said(source, "version")));
    }
    lines.extend(hook_lines(hook));
    let last = get(hook, "lastRun")
        .filter(|last| yes(Some(last)))
        .map_or_else(String::new, |last| format!(", the last {}: {}", ago_now(&value_of(last, "started")), outcome_of(last)));
    lines.push(format!("Runs kept: {}{last}", jsv::show_or(get(hook, "runCount"), "0")));
    lines.join("\n")
}

/// The hook as it will be, before a yes.
fn review_text(review: &Value, adding: bool) -> String {
    let mut lines = vec![
        if adding {
            "This hook runs a shell command on this computer at each matching event of a chat. It will be saved as:"
        } else {
            "This changes a hook that runs a shell command on this computer. After the change it is:"
        }
        .to_owned(),
        format!("  Name: {}", said(review, "name")),
    ];
    if yes(get(review, "description")) {
        lines.push(format!("  About: {}", said(review, "description")));
    }
    lines.push(format!("  State: {}", state_of(review)));
    if !adding {
        lines.push(format!("  Changes: {}", jsv::join(items(get(review, "changes")), ", ")));
    }
    lines.extend(hook_lines(review).iter().map(|line| format!("  {line}")));
    lines.join("\n")
}

/// The command, from --command, --command-file or standard input (the word "-"); nothing when none is given.
fn command_from(context: &mut Context) -> Result<Option<String>> {
    let dash = context.args.iter().any(|arg| arg == "-");
    let command = context.opt("command").map(str::to_owned);
    let file = context.opt("command-file").map(str::to_owned);
    let ways = [command.is_some(), file.is_some(), dash].iter().filter(|way| **way).count();
    if ways > 1 {
        return Err(usage("Give the command one way: --command <text>, --command-file <path>, or - for standard input."));
    }
    if ways == 0 {
        return Ok(None);
    }
    let text = match command {
        Some(text) => text,
        None => {
            let text = if dash || file.as_deref() == Some("-") {
                // Standard input that holds the command cannot also answer the question.
                if !context.flag("yes") {
                    return Err(usage(
                        "The command comes from standard input, which cannot also answer the question. Show the person the command, then give --yes.",
                    ));
                }
                read_all(context)?
            } else {
                let path = file.unwrap_or_default();
                read_text(&path).map_err(|why| CliError::new(format!("The command file {path} can't be read: {why}")))?
            };
            match text.strip_suffix('\n') {
                Some(cut) => cut.strip_suffix('\r').unwrap_or(cut).to_owned(),
                None => text,
            }
        }
    };
    if js::trim(&text).is_empty() {
        return Err(usage("The command is empty."));
    }
    Ok(Some(text))
}

/// The words of "a,b", each once.
fn list_of(text: &str) -> Vec<String> {
    let mut all: Vec<String> = Vec::new();
    for part in text.split([',', '\n']).map(js::trim).filter(|part| !part.is_empty()) {
        if !all.iter().any(|held| held == part) {
            all.push(part.to_owned());
        }
    }
    all
}

/// The fields of a hook that the options give. `before` is the hook an edit starts from.
fn fields_from(context: &mut Context, before: Option<&Value>) -> Result<Map> {
    let bots: Vec<String> = context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect();
    if !bots.is_empty() && context.flag("all-bots") {
        return Err(usage("Give --bot or --all-bots, not both."));
    }
    let tools = context.opt("tools").map(str::to_owned);
    let files = context.opt("files").map(str::to_owned);
    if context.flag("clear-conditions") && (tools.is_some() || files.is_some()) {
        return Err(usage("Give --tools and --files, or --clear-conditions, not both."));
    }
    let command = command_from(context)?;
    let mut timeout = None;
    if let Some(given) = context.opt("timeout") {
        let seconds = js::to_number(&json!(given));
        if !seconds.is_finite() || !(0.25..=30.0).contains(&seconds) {
            return Err(usage("--timeout is a number of seconds from 0.25 to 30."));
        }
        timeout = Some(seconds);
    }
    let conditions: Option<Value> = if context.flag("clear-conditions") {
        Some(Value::Null)
    } else if tools.is_some() || files.is_some() {
        let mut all = Map::new();
        for (key, given) in [("tools", &tools), ("files", &files)] {
            let value = match given {
                Some(text) => Some(json!(list_of(text))),
                None => field(field(before, "conditions"), key).cloned(),
            };
            if let Some(value) = value.filter(|value| length(Some(value)) > 0) {
                all.insert(key.to_owned(), value);
            }
        }
        Some(if all.is_empty() { Value::Null } else { Value::Object(all) })
    } else {
        None
    };
    let mut fields = Map::new();
    if let Some(name) = context.opt("name") {
        fields.insert("name".to_owned(), json!(name));
    }
    if let Some(description) = context.opt("description") {
        fields.insert("description".to_owned(), if description.is_empty() { Value::Null } else { json!(description) });
    }
    if let Some(event) = context.opt("event") {
        fields.insert("event".to_owned(), json!(event));
    }
    if let Some(command) = command {
        fields.insert("command".to_owned(), json!(command));
    }
    if let Some(conditions) = conditions {
        fields.insert("conditions".to_owned(), conditions);
    }
    if context.flag("all-bots") {
        fields.insert("bots".to_owned(), json!("all"));
    }
    if !bots.is_empty() {
        fields.insert("bots".to_owned(), json!(bots));
    }
    if let Some(timeout) = timeout {
        fields.insert("timeoutSec".to_owned(), bk_base::json::number(timeout));
    }
    if context.flag("off") {
        fields.insert("enabled".to_owned(), json!(false));
    }
    Ok(fields)
}

/// Asks after showing.
fn agreed(context: &mut Context, question: &str) -> Result<bool> {
    if !confirm(context, question)? {
        context.note("Nothing was changed.");
        return Ok(false);
    }
    Ok(true)
}

fn market_text(preview: &Value) -> String {
    let mut lines = vec![format!("{} {}   {}", said(preview, "name"), said(preview, "version"), said(preview, "id"))];
    if yes(get(preview, "summary")) {
        lines.push(said(preview, "summary"));
    }
    let author = if yes(get(preview, "author")) { format!(", by {}", said(preview, "author")) } else { String::new() };
    let license = if yes(get(preview, "license")) { format!(", license {}", said(preview, "license")) } else { String::new() };
    lines.push(format!("From {} at {}{author}{license}", said(preview, "marketplaceName"), said(preview, "commit")));
    if length(get(preview, "installed")) > 0 {
        let rows: Vec<String> = items(get(preview, "installed"))
            .iter()
            .map(|row| format!("{} {}{}", jsv::cell(get(row, "id")), said(row, "version"), if yes(get(row, "enabled")) { "" } else { " (off)" }))
            .collect();
        lines.push(format!("Installed here: {}", rows.join(", ")));
    }
    let hook = get(preview, "hook");
    if yes(field(hook, "description")) {
        lines.push(jsv::safe(field(hook, "description")));
    }
    let mut for_all = hook.and_then(Value::as_object).cloned().unwrap_or_default();
    for_all.insert("bots".to_owned(), json!("all"));
    lines.extend(hook_lines(&Value::Object(for_all)).into_iter().filter(|line| !line.starts_with("Bots: ")));
    lines.join("\n")
}

fn hooks_list(context: &mut Context) -> Result<i32> {
    let all = context.call("hooks.list", [])?;
    context.print_with(&all, |all| {
        let hooks = items(get(all, "hooks"));
        if hooks.is_empty() {
            return "No hooks yet. Add one with `botkins hooks add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = hooks
            .iter()
            .map(|hook| {
                let bots = if get(hook, "bots") == Some(&json!("all")) { "all".to_owned() } else { bots_line(hook) };
                let last = get(hook, "lastRun")
                    .filter(|last| yes(Some(last)))
                    .map_or_else(|| "never".to_owned(), |last| format!("{}, {}", outcome_of(last), ago_now(&value_of(last, "started"))));
                vec![
                    said(hook, "name"),
                    jsv::cell(get(hook, "event")),
                    conditions_line(get(hook, "conditions")),
                    bots,
                    state_of(hook).to_owned(),
                    last,
                    jsv::cell(get(hook, "id")),
                ]
            })
            .collect();
        table(&["NAME", "EVENT", "ONLY FOR", "BOTS", "STATE", "LAST RUN", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn hooks_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, HOOK)?;
    let hook = context.call("hooks.get", [json!(reference)])?;
    context.print_with(&hook, hook_text);
    Ok(Exit::OK)
}

fn hooks_add(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_add")?;
    if context.args.iter().any(|arg| arg != "-") {
        return Err(usage("Give the name with --name. The only word a hook takes is - for a command on standard input."));
    }
    if context.opt("name").is_none() {
        return Err(usage("Give the hook a name: --name <text>."));
    }
    if context.opt("event").is_none() {
        return Err(usage(format!("Say when it runs: --event <event>, one of {EVENTS}.")));
    }
    let data = fields_from(context, None)?;
    if !data.contains_key("command") {
        return Err(usage("Give the command: --command <text>, --command-file <path>, or - to read standard input."));
    }
    let data = Value::Object(data);
    let review = context.call("hooks.review", [Value::Null, data.clone()])?;
    context.err(&review_text(&review, true));
    if !agreed(context, "Save this hook?")? {
        return Ok(Exit::FAILED);
    }
    let hook = context.call("hooks.create", [data, json!({"agreed": true})])?;
    context.print_with(&hook, |hook| {
        format!("Added {} ({}). It is {}. Try it with `botkins hooks test {}`.", said(hook, "name"), show(get(hook, "id")), state_of(hook), word_of(hook))
    });
    Ok(Exit::OK)
}

fn hooks_edit(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_update")?;
    let named: Vec<String> = context.args.iter().filter(|arg| *arg != "-").cloned().collect();
    if named.len() != 1 {
        return Err(usage(HOOK));
    }
    let before = context.call("hooks.get", [json!(named[0])])?;
    let patch = fields_from(context, Some(&before))?;
    if patch.is_empty() {
        return Err(usage("Say what to change. `botkins help hooks edit` lists the options."));
    }
    let patch = Value::Object(patch);
    let id = value_of(&before, "id");
    let review = context.call("hooks.review", [id.clone(), patch.clone()])?;
    if length(get(&review, "changes")) == 0 {
        let mut unchanged = review.as_object().cloned().unwrap_or_default();
        unchanged.insert("saved".to_owned(), json!(false));
        context.print(&Value::Object(unchanged), "Nothing changes: the hook is already so.");
        return Ok(Exit::OK);
    }
    context.err(&review_text(&review, false));
    if yes(get(&review, "asks")) && !agreed(context, "Save this change?")? {
        return Ok(Exit::FAILED);
    }
    let mut mark = Map::new();
    if let Some(asks) = get(&review, "asks") {
        mark.insert("agreed".to_owned(), asks.clone());
    }
    let hook = context.call("hooks.update", [id, patch, Value::Object(mark)])?;
    context.print_with(&hook, |hook| format!("Saved {}.", said(hook, "name")));
    Ok(Exit::OK)
}

fn hooks_enable(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_update")?;
    let reference = one(context, HOOK)?;
    let hook = context.call("hooks.get", [json!(reference)])?;
    if yes(get(&hook, "enabled")) {
        context.print_with(&hook, |hook| format!("{} is on.", said(hook, "name")));
        return Ok(Exit::OK);
    }
    context.err(&format!("This switches on a hook that runs a shell command on this computer:\n{}", hook_text(&hook)));
    if !agreed(context, "Switch it on?")? {
        return Ok(Exit::FAILED);
    }
    let now = context.call("hooks.setEnabled", [value_of(&hook, "id"), json!(true), json!({"agreed": true})])?;
    context.print_with(&now, |now| format!("{} is on.", said(now, "name")));
    Ok(Exit::OK)
}

fn hooks_disable(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_disable")?;
    let reference = one(context, HOOK)?;
    let now = context.call("hooks.setEnabled", [json!(reference), json!(false)])?;
    context.print_with(&now, |now| format!("{} is off.", said(now, "name")));
    Ok(Exit::OK)
}

fn hooks_remove(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_delete")?;
    let reference = one(context, HOOK)?;
    let hook = context.call("hooks.get", [json!(reference)])?;
    context.err(&format!("This removes the hook {} ({}) with its run history and its data folder.", js::quoted(&said(&hook, "name")), show(get(&hook, "id"))));
    if !confirm(context, "Remove it?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("hooks.remove", [value_of(&hook, "id"), json!({"agreed": true})])?;
    context.print_with(&gone, |gone| format!("Removed {}.", said(gone, "name")));
    Ok(Exit::OK)
}

fn hooks_test(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_test")?;
    let reference = one(context, HOOK)?;
    let hook = context.call("hooks.get", [json!(reference)])?;
    let mut shown = vec![format!("This runs the hook {} once now, with a sample {} event:", js::quoted(&said(&hook, "name")), said(&hook, "event"))];
    shown.extend(command_lines(get(&hook, "command"), "    "));
    context.err(&shown.join("\n"));
    if !agreed(context, "Run it?")? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("hooks.test", [value_of(&hook, "id"), json!({"agreed": true})])?;
    context.print_with(&result, |done| {
        let code = get(done, "code").filter(|code| !code.is_null()).map_or_else(String::new, |code| format!(", exit code {}", show(Some(code))));
        let mut lines = vec![format!("{}: {} in {} ms{code}", said(done, "name"), outcome_of(done), show(get(done, "ms")))];
        if yes(get(done, "note")) {
            lines.push(said(done, "note"));
        }
        if let Some(answer) = get(done, "result").filter(|answer| yes(Some(answer))) {
            lines.push(format!("Answer: {}", safe(&js::stringify(answer))));
        }
        if yes(get(done, "error")) {
            lines.push("Error output:".to_owned());
            lines.extend(command_lines(get(done, "error"), "    "));
        }
        lines.join("\n")
    });
    Ok(if get(&result, "outcome") == Some(&json!("ok")) { Exit::OK } else { Exit::FAILED })
}

fn hooks_runs(context: &mut Context) -> Result<i32> {
    let reference = one(context, HOOK)?;
    let mut args = vec![json!(reference)];
    if let Some(given) = context.opt("limit") {
        let limit = js::to_number(&json!(given));
        if limit.fract() != 0.0 || !(1.0..=50.0).contains(&limit) {
            return Err(usage("--limit is a whole number from 1 to 50."));
        }
        args.push(bk_base::json::number(limit));
    }
    let done = context.call_with("hooks.runs", args)?;
    context.print_with(&done, |done| {
        let runs = items(get(done, "runs"));
        if runs.is_empty() {
            return "This hook has not run yet.".to_owned();
        }
        let rows: Vec<Vec<String>> = runs
            .iter()
            .map(|run| {
                let kept = |key: &str| get(run, key).filter(|value| !value.is_null());
                let what = match kept("result").or_else(|| kept("note")) {
                    Some(value) => show(Some(value)),
                    None => kept("error").map_or_else(String::new, |error| show(Some(error)).rsplit('\n').next().unwrap_or("").to_owned()),
                };
                vec![
                    ago_now(&value_of(run, "started")),
                    outcome_of(run),
                    jsv::cell(get(run, "trigger")),
                    jsv::cell(get(run, "event")),
                    safe(&jsv::cell(get(run, "toolName"))),
                    format!("{} ms", show(get(run, "ms"))),
                    js::head(&safe(&what), 60).to_owned(),
                ]
            })
            .collect();
        table(&["WHEN", "OUTCOME", "TRIGGER", "EVENT", "TOOL", "TIME", "WHAT IT DID"], &rows)
    });
    Ok(Exit::OK)
}

fn market_show(context: &mut Context) -> Result<i32> {
    let id = one(context, LISTING)?;
    let preview = context.call("market.hookPreview", [json!(id)])?;
    context.print_with(&preview, |preview| {
        let token = show(get(preview, "token"));
        format!(
            "{}\nToken: {token}   (good for 10 minutes)\nInstall exactly this: `botkins hooks market install --yes --token {token} -- {}`",
            market_text(preview),
            shell_word(&show(get(preview, "id")), "<its id>")
        )
    });
    Ok(Exit::OK)
}

fn market_install(context: &mut Context) -> Result<i32> {
    not_for_bots(context, "hook_add")?;
    let id = one(context, LISTING)?;
    let bots: Vec<String> = context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect();
    let all = context.flag("all-bots");
    if !bots.is_empty() && all {
        return Err(usage("Give --bot or --all-bots, not both."));
    }
    let word = shell_word(&id, "<its id>");
    let look = format!(
        "Look at it first: `botkins hooks market show -- {word}`. Then give the token that it prints: `botkins hooks market install --yes --token <token> -- {word}`."
    );
    let agreed_already = context.flag("yes");
    let token = context.opt("token").map(str::to_owned);
    let revision = context.opt("revision").map(str::to_owned);
    if agreed_already && token.is_none() {
        return Err(usage(format!("--yes needs --token for a hook. {look}")));
    }
    if token.is_some() && !agreed_already {
        return Err(usage("--token goes with --yes."));
    }
    if token.is_some() && revision.is_some() {
        return Err(usage("The token names what you looked at: give --token or --revision, not both."));
    }
    // Bots are sent only when the person chose them: an update keeps the installed hook's bots, a new install is for every
    // bot.
    let mut options = Map::new();
    if !bots.is_empty() {
        options.insert("bots".to_owned(), json!(bots));
    } else if all {
        options.insert("bots".to_owned(), json!("all"));
    }
    let off = context.flag("off");
    if off {
        options.insert("enabled".to_owned(), json!(false));
    }
    let who = if !bots.is_empty() {
        bots.iter().map(|bot| safe(bot)).collect::<Vec<_>>().join(", ")
    } else if all {
        "every bot, also new ones".to_owned()
    } else {
        "every bot, also new ones (an update keeps the bots it has)".to_owned()
    };
    let mut for_lines = vec![format!("Bots: {who}")];
    if off {
        for_lines.push("It is installed switched off.".to_owned());
    }
    let chosen = options.contains_key("bots");
    // A service that doesn't say which bots the installed hook runs for can't keep them: an update would widen it.
    let keep_bots = |preview: &Value| -> Result<()> {
        let installed = items(get(preview, "installed"));
        if installed.first().is_some_and(|row| get(row, "bots").is_none()) && !chosen {
            return Err(CliError::new("This service can't keep the installed hook's bots on an update. Update Botkins, or give --bot or --all-bots."));
        }
        Ok(())
    };
    // With --yes, the listing is read once to see whether this is an update (the token still decides what is installed).
    if agreed_already && !chosen {
        keep_bots(&context.call("market.hookPreview", [json!(id)])?)?;
    }
    let token = if agreed_already {
        let mut lines = vec![format!("Installing the hook {} that `hooks market show` printed with this token.", safe(&id))];
        lines.extend(for_lines);
        context.err(&lines.join("\n"));
        json!(token)
    } else {
        // The token installs exactly what was shown: a new look here gives the one that this person sees now.
        let preview = context.call("market.hookPreview", [json!(id)])?;
        keep_bots(&preview)?;
        let mut lines = vec![market_text(&preview)];
        lines.extend(for_lines);
        context.err(&lines.join("\n"));
        if revision.is_some_and(|revision| get(&preview, "commit").and_then(Value::as_str) != Some(revision.as_str())) {
            return Err(CliError::new(format!("The catalog changed after you looked at it. {look}")));
        }
        if !context.stdin.is_tty() || context.json {
            return Err(usage(format!("This hook runs a shell command on this computer. {look}")));
        }
        let event = jsv::safe(field(get(&preview, "hook"), "event"));
        if !confirm(context, &format!("Install it and let it run this command at each {event} event?"))? {
            return Ok(Exit::FAILED);
        }
        value_of(&preview, "token")
    };
    options.insert("agreed".to_owned(), json!(true));
    let hook = context.call("market.hookInstall", [token, Value::Object(options)])?;
    context.print_with(&hook, |hook| {
        format!("Installed {} ({}). It is {}. Try it with `botkins hooks test {}`.", said(hook, "name"), show(get(hook, "id")), state_of(hook), word_of(hook))
    });
    Ok(Exit::OK)
}
