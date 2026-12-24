//! The commands of `desktop/cli/commands/bots.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    datefmt,
    input::{confirm, file_text},
    jsv::{self, field, get, items, show, show_or, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::shell_word,
};
use bk_base::{Map, Value, js, json};
use regex::Regex;
use std::time::Duration;

/// The commands of `cli/commands/bots.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("bots", Node::group("List, add, change and remove bots", vec![
                ("duplicate", Node::leaf("Make a copy of a bot", "botkins bots duplicate <bot>", bots_duplicate)
                    .details("The copy has the same role, instructions and model, and the name \"<name> copy\". It has no chats and no memory of its own yet.")),
                ("reload-tools", Node::leaf("Reconnect a bot's tools in all its chats", "botkins bots reload-tools <bot>", bots_reload_tools)
                    .details("Each of the bot's chats starts its harness afresh at its next turn, so it connects to Botkins' own tools and the bot's MCP servers again. Conversations and messages stay. A chat in a turn reloads when the turn ends. In one chat, type /reload-tools.")),
                ("order", Node::leaf("Show the order of the bots, or put some first", "botkins bots order [<bot>…]", bots_order)
                    .details("With no bot, this lists the bots in their order. The bots that you name go first, in the order that you give them. The other bots follow in the order they have now. The first bot is the primary bot.")
                    .arguments(json!([{"name":"bot","required":false,"many":true}]))),
                ("primary", Node::leaf("Make a bot the primary bot", "botkins bots primary <bot>", bots_primary)
                    .details("The primary bot is the first one. It is never hidden, and it cannot be hidden while it is the first.")),
                ("flags", Node::leaf("Show or change whether a bot is pinned, hidden, open to teamwork, and its section", "botkins bots flags <bot> [--pin | --unpin] [--hide | --show] [--teamwork | --no-teamwork] [--section <section> | --no-section]", bots_flags)
                    .options(vec![Opt::flag("pin", "Pin the bot in the list"), Opt::flag("unpin", "Take the pin away"), Opt::flag("hide", "Hide the bot from the list (the primary bot cannot be hidden)"), Opt::flag("show", "Show a hidden bot again"), Opt::flag("teamwork", "Other bots may ask this bot for help"), Opt::flag("no-teamwork", "Leave this bot out when bots ask each other for help"), Opt::text("section", "section", "Put the bot in this section, by its name or id (see `botkins bots sections list`)"), Opt::flag("no-section", "Take the bot out of its section")])
                    .details("With no option, this shows the flags. Only what you name changes.")),
                ("proactive", Node::leaf("Show or change a bot's Proactive agent (experimental)", "botkins bots proactive <bot> [on | off] [--add <person>] [--remove <person>] [--person <person>] [--alerts <on|off>] [--notify <on|off>] [--every <minutes>] [--look-around <hours>] [--active-hours <HH:MM-HH:MM|off>] [--active-days <list|all>] [--max-alerts <n>] [--deliver <chat|feed>] [--watch <runs,tasks,requests,context|none>] [--rules <text> | --rules-file <path>] [--reset] [--yes]", bots_proactive)
                    .options(vec![Opt::text("add", "person", "Look out for this person too: owner, or a team member's name or id (their role must see the bot)"), Opt::text("remove", "person", "Stop looking out for this person"), Opt::text("person", "person", "The person --alerts and --notify are for. Without it they are for the owner"), Opt::text("alerts", "on|off", "Turn that person's own check on or off"), Opt::text("notify", "on|off", "Whether that person is notified of an alert. Off still delivers it, quietly"), Opt::text("every", "minutes", "Minutes between its checks for changes: 15, 30, 60 or 120 (a check with nothing new uses no model)"), Opt::text("look-around", "hours", "Hours between its looks around its own sources: 0 (never), 1, 2, 3, 6 or 12 (each look uses the model)"), Opt::text("max-alerts", "n", "Preferred alerts per day per person: 3, 6, 10 or 20. The bot can send more when needed"), Opt::text("active-hours", "HH:MM-HH:MM|off", "Only check in this window, e.g. 07:00-22:00, in the computer's Proactive time zone. Overnight windows are allowed"), Opt::text("active-days", "list|all", "Opening days for active hours, e.g. mon,wed,fri or all"), Opt::text("deliver", "chat|feed", "Where alerts go: the bot's chat with the person, or their Feed"), Opt::text("watch", "list", "What Botkins watches for it: runs, tasks, requests, context, or none"), Opt::text("rules", "text", "Your own rules for what is worth telling you (up to 2000 characters)"), Opt::text("rules-file", "path", "Read the rules from a file. \"-\" reads standard input"), Opt::flag("reset", "Forget this bot's Proactive settings and routine"), Opt::flag("yes", "Don't ask first")])
                    .details("Each bot has its own Proactive agent: with no option this shows it. `on` finishes its setup and turns it on (for the owner, when it looks out for nobody yet); `off` turns the bot's agent off for everyone. The computer's switch is the preference `proactive.enabled` and pauses every bot's agent without forgetting its settings. Turning an agent on is shown first and needs your yes (--yes with no terminal), because the bot then wakes with nobody watching, reads what its tools reach and messages you. A bot looks out for several people: --add and --remove say who, and --alerts and --notify set one person's own check and whether they are notified (an alert goes only to the person it is about). Botkins keeps one routine for each person, named \"<bot> looks out for <person>\" in `botkins routines list`; `botkins routines run` on it checks now. `botkins bots alert` acts on an alert. Only what you name changes.")
                    .arguments(json!([{"name":"bot","required":true},{"name":"state","required":false}]))),
                ("alert", Node::leaf("List recent recommendations. Choose a reply or snooze the topic for a day.", "botkins bots alert <bot> [<alert> <take | alternative | later>]", bots_alert)
                    .details("With only the bot, this lists recent alerts with their IDs and available actions. `take` starts the first action. `alternative` starts the second if one is listed. Both open a new private chat. Tools still ask for approval as usual. `later` holds the topic back for a day. Each alert is acted on once. These are the owner's alerts: a team member acts on theirs in the app.")
                    .arguments(json!([{"name":"bot","required":true},{"name":"alert","required":false},{"name":"action","required":false}]))),
                ("memory", Node::leaf("Show, search, explain, preview imports for, or replace a bot's memory", "botkins bots memory <bot> [--file <path> | --clear | --history | --search <query> | --explain <id-or-query> | --forget <entry-id> | --undo <entry-id> | --share <default|on|off> | --import-summary <path> | --import-zip <path> | --import-connectors | --import-cancel <id>] [--kind <kind>] [--provider <auto|chatgpt|claude|gemini>] [--yes]", bots_memory)
                    .options(vec![Opt::text("file", "path", "Replace MEMORY.md with the text of this file. \"-\" reads standard input"), Opt::flag("clear", "Clear MEMORY.md"), Opt::flag("history", "Show tiered memory history (bank, daily logs, and recent forgotten entries)"), Opt::text("search", "query", "Search tiered memory entries for this bot"), Opt::text("explain", "id-or-query", "Explain provenance and supersede history for an entry id or query"), Opt::text("kind", "kind", "Filter --history or --search by kind (world, experience, opinion, rule, reflection, episode, person)"), Opt::text("forget", "entry-id", "Forget a bank memory entry (30-day undo tombstone)"), Opt::text("undo", "entry-id", "Restore a forgotten bank memory entry within 30 days"), Opt::text("share", "default|on|off", "Set this bot's memory sharing override (default, on, or off)"), Opt::text("import-summary", "path", "Read-only preview of candidate memories from a Markdown summary file (\"-\" for stdin)"), Opt::text("import-zip", "path", "Read-only preview of candidate memories from a ChatGPT, Claude, or Gemini export ZIP"), Opt::flag("import-connectors", "Show mail and calendar connectors available for 30-day import scan in the app"), Opt::text("import-cancel", "id", "Cancel an in-flight memory import preview or staged upload"), Opt::text("provider", "auto|chatgpt|claude|gemini", "Export provider override for --import-zip (default: auto)"), Opt::flag("yes", "Don't ask first")])
                    .details("With no option, this prints MEMORY.md (--json gives the text as it is). Use --history, --search, or --explain to inspect tiered bank and daily entries with sources. --forget marks a bank entry forgotten (restorable with --undo for 30 days). --import-summary and --import-zip run read-only previews and discard the preview session; saving imported memories and running the 30-day mail/calendar scan require direct owner confirmation in the Botkins desktop or phone app (Bot > Memory > Import).")),
                ("profile", Node::leaf("Show a bot's profile files, or replace one from a file", "botkins bots profile <bot> [<file>] [--file <path>] [--yes]", bots_profile)
                    .options(vec![Opt::text("file", "path", "Replace the profile file with the text of this file. \"-\" reads standard input"), Opt::flag("yes", "Don't ask first")])
                    .details("A bot's profile files are AGENTS.md, USER.md, IDENTITY.md, PERSONALITY.md, TOOLS.md and PROACTIVE_PREFERENCES.md. With only the bot, this lists them; with a file's name, it prints that file (--json gives the text as it is). --file replaces it and asks first when it has text. With no terminal, or with the text on standard input, it needs --yes.")),
                ("traces", Node::leaf("Show a bot's proactive checks and skipped wakes, or one trace by run or card", "botkins bots traces <bot> [--run <runId>] [--card <cardId>] [--topic <text>] [--since <iso>] [--until <iso>] [--limit <1-50>]", bots_traces)
                    .options(vec![Opt::text("run", "id", "Look up a run or a skipped wake by run or trace id"), Opt::text("card", "id", "Filter by delivered card id"), Opt::text("topic", "text", "Filter by topic word or phrase"), Opt::text("since", "iso", "Only traces at or after this ISO time"), Opt::text("until", "iso", "Only traces at or before this ISO time"), Opt::text("limit", "n", "Maximum traces to return (1 to 50)")])),
                ("voice-context", Node::leaf("Show or rebuild a bot's compiled voice context digest", "botkins bots voice-context <bot> [--rebuild]", bots_voice_context)
                    .options(vec![Opt::flag("rebuild", "Rebuild the voice context digest now from the bot's sources")])
                    .details("Shows the short compiled brief the bot uses in live voice calls, or rebuilds it from IDENTITY.md, USER.md, MEMORY.md, PROACTIVE_PREFERENCES.md and any continuity files.")),
                ("learning", Node::leaf("Show what a bot learned from your corrections and its failures, or turn it on or off", "botkins bots learning <bot> [--on | --off] [--feed <on|off>] [--max-changes <1-10|default>] [--upkeep <on|off>] [--pass <id=on|off>]... [--runs] [--undo <promoteId>] [--history] [--undo-change <changeId>] [--stop] [--keep-skill <name>] [--retire-skill <name>] [--restore-skill <name>] [--forget-skill <name>] [--reset] [--yes]", bots_learning)
                    .options(vec![Opt::flag("on", "Turn the bot's self-improvement on"), Opt::flag("off", "Turn it off: nothing is recorded and no review runs"), Opt::text("feed", "on|off", "Post one Feed item when a review changes something"), Opt::text("max-changes", "n", "Changes one review may make: 1 to 10, or default (the computer's, else 3)"), Opt::text("upkeep", "on|off", "Turn background memory and learning upkeep passes on or off for this bot"), Opt::many("pass", "id=on|off", "Turn one background upkeep pass on or off for this bot (repeat for more)"), Opt::flag("runs", "List recent background upkeep runs for this bot"), Opt::text("undo", "promoteId", "Undo one promoted background upkeep run"), Opt::flag("history", "List what the bot learned, why, and whether Undo can take it back"), Opt::text("undo-change", "changeId", "Take back one learned change; later edits stay, and a change edited since is left as it is"), Opt::flag("stop", "Stop the background upkeep pass currently running for this bot"), Opt::text("keep-skill", "name", "Mark one learned skill as kept"), Opt::text("retire-skill", "name", "Retire one learned skill (moved aside, restorable)"), Opt::text("restore-skill", "name", "Restore one retired learned skill to trial"), Opt::text("forget-skill", "name", "Remove one skill the bot learned"), Opt::flag("reset", "Forget every signal, change and count it kept"), Opt::flag("yes", "Don't ask first")])
                    .details("Each bot notes the times you correct it, state a rule, or one of its tools fails, with no model. When a pattern comes back (3 times in 2 chats within 30 days), when you state a rule outright, or when an earlier change can be judged, it reviews itself quietly and changes only its own memory, USER.md, AGENTS.md and its own learned skills (a shared skill's name makes a private version for this bot only), at most --max-changes changes at a time (3 unless the bot or the preference `selfImprovementMaxChanges` says otherwise), each with how to undo it. Background upkeep runs registered passes during quiet moments and overnight (`botkins preferences set upkeep on|off` is the computer switch), including the daily `skills-review` pass that evaluates trial skills when their review window closes. Anything other bots read comes to you as an Idea. --history lists each learned change with its reason; --undo-change takes one back without touching later edits. --undo, --undo-change, --retire-skill, --forget-skill and --reset ask first (--yes with no terminal).")),
                ("sections", Node::group("List, add, rename and remove the sections that group the bots", vec![
                    ("list", Node::leaf("List the sections and the bots in each", "botkins bots sections list", bots_sections_list)),
                    ("add", Node::leaf("Add a section", "botkins bots sections add <name>", bots_sections_add)),
                    ("rename", Node::leaf("Rename a section", "botkins bots sections rename <section> <name>", bots_sections_rename)),
                    ("move", Node::leaf("Move a section to a place on Home (1 is the top)", "botkins bots sections move <section> <place>", bots_sections_move)),
                    ("remove", Node::leaf("Remove a section. Its bots stay, in no section", "botkins bots sections remove <section> [--yes]", bots_sections_remove)
                        .options(vec![Opt::flag("yes", "Don't ask first")])
                        .details("Give the whole name, or the id. The start of a name is not enough for a removal.")),
                ])),
                ("import", Node::leaf("List the agents that a provider has, and bring some in as bots", "botkins bots import [<agent>…] [--yes]", bots_import)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("With no agent, this lists the agents of the providers that are on (for Copilot, the files in ~/.copilot/agents), and whether each is a bot already.\nWith one or more agents, by name, this makes a bot of each. The bot is a copy: later changes to the agent do not reach it. An agent that is a bot already is left out.\nAn agent's instructions are someone else's words, and they steer the bot. So the command shows each agent first: its role, its model and its whole instructions. It then asks. With no terminal it needs --yes. The text is printed on standard error with --yes and with --json too.")
                    .arguments(json!([{"name":"agent","required":false,"many":true}]))),
                ("export", Node::leaf("Write a bot as a portable agent file, to import on another computer", "botkins bots export <bot> [--output <file>] [--include-memory] [--include-routines] [--include-scripts] [--no-user-profile] [--format bundle|json] [--yes]", bots_export)
                    .options(vec![Opt::text("output", "file", "Write the file here. \"-\" prints it. Without it, <bot-name>.botkins-agent.json in this folder"), Opt::flag("include-memory", "Add the bot's memory (MEMORY.md)"), Opt::flag("include-routines", "Add the bot's routines: name, cadence, instructions and where results go. Not their scripts"), Opt::flag("include-scripts", "With --include-routines, add routine scripts too. A script runs on the computer that imports it, outside any sandbox"), Opt::flag("no-user-profile", "Leave out USER.md, which describes you"), Opt::text("format", "bundle|json", "bundle (the default) is the whole bot. json is a plain template file, as `botkins templates export` writes it"), Opt::flag("yes", "Don't ask first")])
                    .details("The file holds the bot's name, role, about text, look, instructions, model, its IDENTITY.md, AGENTS.md and USER.md, its tool settings, its own skills (by their text), marketplace skills (by name and version), the names of the MCP servers it uses and the names of the projects it may use.\nIt never holds a credential or its id, a key or token, a sign-in or connection, a chat, a device or pairing, or a path of this computer: paths and text shaped like a key are taken out, and the export stops if a saved credential's value is in the bot's words. Skills the bot learned by itself stay here.\nUSER.md describes you. It is in the file unless you give --no-user-profile: read the file before you share it.\nBring it in on another computer with `botkins bots import-file <file>`. An existing file is replaced only after a yes.")),
                ("import-file", Node::leaf("Make a new bot from an agent file that `botkins bots export` wrote", "botkins bots import-file <file> [--name <text>] [--yes]", bots_import_file)
                    .options(vec![Opt::text("name", "text", "The new bot's name (the file's without it)"), Opt::flag("yes", "Don't ask first")])
                    .details("\"-\" reads standard input. A plain template file (`botkins templates export`) works too.\nThis always makes a new bot and never changes one you have. When a bot has the name already, the new one gets a number (\"Scout 2\"). Its routines come in paused: turn them on with `botkins routines resume`.\nThe file holds someone's words, and they steer the bot. So the command shows the bot's role, model, instructions, routines and each routine script in full first, and asks. With no terminal, or with the file on standard input, it needs --yes. A routine script runs on this computer outside any sandbox.\nMCP servers and projects are matched by name. What this computer doesn't have, and marketplace skills to install, are listed after.")),
            ])),
        ("templates", Node::group("Save, share and remove bot templates", vec![
                ("list", Node::leaf("List the templates", "botkins templates list", templates_list)),
                ("show", Node::leaf("Show one template, with its instructions", "botkins templates show <template>", templates_show)
                    .details("A template of your own by its name or id, or one from a marketplace by its id from `botkins templates browse` (name@marketplace).")),
                ("browse", Node::leaf("List the agent templates the marketplaces offer", "botkins templates browse [<search>] [--category <id>] [--marketplace <id>]", templates_browse)
                    .options(vec![Opt::text("category", "id", "Only this category (writing, productivity, …)"), Opt::text("marketplace", "id", "Only this marketplace")])
                    .details("The same templates as Marketplace › Agents. Show one with `botkins templates show <id>`, and make a bot from it with `botkins templates use <id>`.")),
                ("use", Node::leaf("Make a bot from a saved or marketplace template", "botkins templates use <template> [--name <text>] [--yes]", templates_use)
                    .options(vec![Opt::text("name", "text", "The bot's name (the template's without it)"), Opt::flag("yes", "Don't ask first")])
                    .details("Shows the template, including any skills and paused routines, before asking to create the bot. With no terminal it needs --yes. Change the bot afterwards with `botkins bots edit`.")),
                ("save", Node::leaf("Save a bot's setup as a template", "botkins templates save <bot> [--name <text>]", templates_save)
                    .options(vec![Opt::text("name", "text", "The template's name (the bot's name without it)")])),
                ("rename", Node::leaf("Rename a template", "botkins templates rename <template> <name>", templates_rename)),
                ("remove", Node::leaf("Remove a template", "botkins templates remove <template> [--yes]", templates_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("Give the whole name, or the id. The start of a name is not enough for a removal.")),
                ("export", Node::leaf("Write a template, or a bot as a template, as a file that can be shared", "botkins templates export [<template>] [--bot <bot>] [--file <path>] [--yes]", templates_export)
                    .options(vec![Opt::text("bot", "bot", "Export this bot's setup, not a saved template"), Opt::text("file", "path", "Write the file here. \"-\", or no --file, prints it"), Opt::flag("yes", "Don't ask first")])
                    .details("Give a template, or --bot. The file is JSON. It holds the name, role, about text, instructions, look, and any bundled skills and routines. Printed as text, it has each character that hides or turns text written as its number; --file and --json give it as it is. An existing file is replaced only after a yes. The app also keeps a copy among the bot's files.")
                    .arguments(json!([{"name":"template","required":false}]))),
                ("import", Node::leaf("Save the template of a file that someone shared", "botkins templates import <file> [--yes]", templates_import)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("\"-\" reads standard input. A template file holds someone else's words, and they steer a bot made from it. So the command shows the name, role, about text and whole instructions first, and asks. With no terminal, or with the file on standard input, it needs --yes. The text is printed on standard error with --yes and with --json too. This saves a template only; no bot is made.")),
            ])
                .details("A template holds a bot's name, role, about text, instructions, look, and any bundled skills and routines. Save one from a bot, export it as a file, or import one that someone shared.")),
    ]
}

fn safe(value: Option<&Value>) -> String {
    jsv::safe(value)
}

/// A name written for a person: its words are safe.
fn named(value: Option<&Value>) -> String {
    safe(value)
}

/// A bot named as a word of a command that is printed for someone to run.
fn bot_word(name: Option<&Value>) -> String {
    shell_word(&show(name), "<the bot>")
}

/// An option's word, owned, so that the context can be used again while it is held.
fn opt(context: &Context, name: &str) -> Option<String> {
    context.opt(name).map(str::to_owned)
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// What must be seen is written to standard error whatever --json is: a caller that reads JSON still shows its person
/// what it brings in.
fn shown(context: &mut Context, text: &str) {
    context.err(text);
}

/// A long text as it can be shown: each line safe, a tab as spaces.
fn safe_lines(text: &str) -> String {
    text.replace("\r\n", "\n").replace('\r', "\n").split('\n').map(|line| crate::shared::safe(&line.replace('\t', "    "))).collect::<Vec<_>>().join("\n")
}

fn indent(text: &str, by: &str) -> String {
    safe_lines(text).split('\n').map(|line| if line.is_empty() { String::new() } else { format!("{by}{line}") }).collect::<Vec<_>>().join("\n")
}

fn indent_value(value: Option<&Value>, by: &str) -> String {
    indent(&show(value), by)
}

/// The text comes from standard input, so a question cannot be asked of the person: the yes must be in the command.
fn stdin_means_yes(context: &Context, path: Option<&str>) -> Result<()> {
    if path == Some("-") && !context.flag("yes") {
        return Err(usage("The text comes from standard input, so there is no way to ask first. Run it again with --yes."));
    }
    Ok(())
}

fn count(number: usize, word: &str) -> String {
    format!("{number} {word}{}", if number == 1 { "" } else { "s" })
}

/// `count(value, word)` of a number that came from the service.
fn count_of(value: Option<&Value>, word: &str) -> String {
    format!("{} {word}{}", show(value), if value == Some(&json!(1)) { "" } else { "s" })
}

/// The text of a time as the command writes the start of it: `String(value ?? "").slice(from, to)`.
fn slice_text(value: Option<&Value>, to: usize) -> String {
    js::head(&show_or(value, ""), to).to_owned()
}

/// `String(value ?? "").slice(0, 16).replace("T", " ")`.
fn minute_text(value: Option<&Value>) -> String {
    slice_text(value, 16).replacen('T', " ", 1)
}

fn fixed2(value: Option<&Value>) -> String {
    js::fixed(jsv::number(value), 2)
}

fn head(text: String, to: usize) -> String {
    js::head(&text, to).to_owned()
}

/// `value != null`.
fn present(value: Option<&Value>) -> bool {
    !matches!(value, None | Some(Value::Null))
}

/// `text.replace(/\s+/g, " ")`.
fn collapse(text: &str) -> String {
    let mut out = String::new();
    let mut spaced = false;
    for c in text.chars() {
        if js::is_space(c) {
            if !spaced {
                out.push(' ');
            }
            spaced = true;
        } else {
            out.push(c);
            spaced = false;
        }
    }
    out
}

fn place_text(bot: &Value) -> String {
    [
        format!("{}{}   {}", named(get(bot, "name")), if yes(get(bot, "primary")) { " (the primary bot)" } else { "" }, show(get(bot, "id"))),
        format!("Pinned: {}", if yes(get(bot, "pinned")) { "yes" } else { "no" }),
        format!("Hidden: {}", if yes(get(bot, "hidden")) { "yes" } else { "no" }),
        format!(
            "Teamwork: {}",
            if yes(get(bot, "teamwork")) { "on (other bots may ask it for help)" } else { "off (it is left out when bots ask each other for help)" }
        ),
        format!(
            "Section: {}",
            match get(bot, "section").filter(|section| yes(Some(section))) {
                Some(section) => named(get(section, "name")),
                None => "none".to_owned(),
            }
        ),
    ]
    .join("\n")
}

fn table_of(headers: &[&str], rows: Vec<Vec<String>>) -> String {
    table(headers, &rows)
}

/// A bot's self-improvement as `bots learning` shows it.
fn learning_text(view: &Value) -> String {
    let state = if !yes(get(view, "hostOn")) {
        "off on this computer (`botkins preferences set selfImprovement on`)".to_owned()
    } else if yes(get(view, "on")) {
        format!("on{}", if yes(get(view, "running")) { ", reviewing now" } else { "" })
    } else {
        "off".to_owned()
    };
    let turns = get(view, "turns30");
    let mut lines = vec![format!(
        "{}: self-improvement is {state}. {} in the last 30 days.{}",
        named(get(view, "name")),
        count_of(turns, "turn"),
        if yes(get(view, "report")) { "" } else { " Feed posts are off." }
    )];
    if let Some(host) = get(view, "upkeepHostOn") {
        let _ = host;
        let upkeep_state = if !yes(get(view, "upkeepHostOn")) {
            "off on this computer (`botkins preferences set upkeep on`)".to_owned()
        } else if get(view, "upkeep") != Some(&json!(false)) {
            format!(
                "on{}",
                match get(view, "upkeepActivePass").filter(|pass| yes(Some(pass))) {
                    Some(pass) => format!(", running {}", safe(get(pass, "passId"))),
                    None => String::new(),
                }
            )
        } else {
            "off".to_owned()
        };
        let spend = js::fixed(jsv::number(Some(jsv::or(get(view, "upkeepSpendToday"), &json!(0)))), 2);
        lines.push(format!("Background upkeep: {upkeep_state}. Today's spend: ${spend} at API rates."));
    }
    let from = match get(view, "maxChangesFrom").and_then(Value::as_str) {
        Some("bot") => " (this bot's own)",
        Some("computer") => " (the computer's default)",
        _ => " (the default)",
    };
    lines.push(format!("Changes per review: {}{from}.", show(get(view, "maxChanges"))));
    if let Some(last) = get(view, "lastRetro").filter(|last| yes(Some(last))) {
        let at = show(get(last, "at"));
        lines.push(format!(
            "Last review: {} ({}, {}){}.",
            js::head(&at, 16).replacen('T', " ", 1),
            show(get(last, "mode")),
            show_or(get(last, "status"), "done"),
            if yes(get(last, "error")) { format!(": {}", safe(get(last, "error"))) } else { String::new() }
        ));
    }
    if jsv::filled(get(view, "upkeepPasses")) {
        lines.push(String::new());
        lines.push("Background passes:".to_owned());
        lines.push(table_of(
            &["PASS", "CADENCE", "ENABLED", "LAST RUN"],
            items(get(view, "upkeepPasses"))
                .iter()
                .map(|p| {
                    vec![
                        safe(get(p, "id")),
                        safe(get(p, "cadence")),
                        (if yes(get(p, "enabled")) { "on" } else { "off" }).to_owned(),
                        if yes(get(p, "lastRun")) { minute_text(get(p, "lastRun")) } else { "-".to_owned() },
                    ]
                })
                .collect(),
        ));
    }
    let repairs = if jsv::filled(get(view, "repairs")) { items(get(view, "repairs")) } else { items(get(view, "openRepairs")) };
    if !repairs.is_empty() {
        lines.push(String::new());
        lines.push("Repair threads:".to_owned());
        lines.push(table_of(
            &["ID", "LABEL", "STATUS", "OPENED", "REFS", "CHANGED"],
            repairs
                .iter()
                .take(15)
                .map(|r| {
                    let changed = match get(r, "changed") {
                        Some(changed) if !changed.is_null() => safe(Some(changed)),
                        _ => {
                            if yes(get(r, "closedAt")) {
                                crate::shared::safe(&format!("closed {}", slice_text(get(r, "closedAt"), 10)))
                            } else {
                                "-".to_owned()
                            }
                        }
                    };
                    vec![
                        safe(get(r, "id")),
                        head(safe(get(r, "label")), 40),
                        safe(get(r, "status")),
                        slice_text(get(r, "openedAt"), 10),
                        jsv::length(field(Some(r), "source")).to_string(),
                        head(changed, 44),
                    ]
                })
                .collect(),
        ));
    }
    if jsv::filled(get(view, "upkeepRuns")) {
        lines.push(String::new());
        lines.push("Recent upkeep runs:".to_owned());
        lines.push(table_of(
            &["PROMOTE ID", "PASS", "STATUS", "COST", "TIME", "CHANGES"],
            items(get(view, "upkeepRuns")).iter().take(15).map(|r| upkeep_row(r, 50)).collect(),
        ));
    }
    let pending = items(get(view, "pending"));
    lines.push(String::new());
    lines.push((if pending.is_empty() { "Nothing waiting to review." } else { "Waiting to review:" }).to_owned());
    if !pending.is_empty() {
        lines.push(table_of(
            &["PATTERN", "KIND", "TIMES", "CHATS", "LAST"],
            pending
                .iter()
                .take(10)
                .map(|p| {
                    vec![
                        head(safe(get(p, "key")), 48),
                        jsv::cell(get(p, "kind")),
                        show(get(p, "count")),
                        jsv::length(get(p, "chats")).to_string(),
                        slice_text(get(p, "last"), 10),
                    ]
                })
                .collect(),
        ));
    }
    let open = items(get(view, "open"));
    lines.push(String::new());
    lines.push((if open.is_empty() { "No changes being watched." } else { "Changes being watched:" }).to_owned());
    if !open.is_empty() {
        lines.push(table_of(
            &["ID", "TARGET", "VERDICT", "CHANGE"],
            open.iter()
                .map(|c| {
                    vec![
                        jsv::cell(get(c, "id")),
                        head(safe(get(c, "target")), 20),
                        format!("{} ({})", show(get(c, "verdict")), safe(get(c, "reason"))),
                        head(safe(get(c, "change")), 60),
                    ]
                })
                .collect(),
        ));
    }
    if jsv::filled(get(view, "learnedSkills")) {
        lines.push(String::new());
        lines.push("Learned skills:".to_owned());
        lines.push(table_of(
            &["NAME", "STATUS", "TREND", "NEXT REVIEW", "WHEN TO USE"],
            items(get(view, "learnedSkills"))
                .iter()
                .map(|s| {
                    let status = field(get(s, "measure"), "status");
                    let status = if present(status) {
                        status
                    } else if present(get(s, "verdict")) {
                        get(s, "verdict")
                    } else {
                        Some(&Value::Null)
                    };
                    let status = match status {
                        Some(Value::Null) | None => "legacy".to_owned(),
                        other => safe(other),
                    };
                    let trend = field(get(s, "trend"), "summary");
                    vec![
                        safe(get(s, "name")),
                        status,
                        head(safe(Some(jsv::or(trend, &json!("-")))), 32),
                        if yes(get(s, "nextReview")) { slice_text(get(s, "nextReview"), 10) } else { "-".to_owned() },
                        head(safe(get(s, "description")), 50),
                    ]
                })
                .collect(),
        ));
    }
    if jsv::filled(get(view, "recent")) {
        lines.push(String::new());
        lines.push("Recently decided:".to_owned());
        lines.push(table_of(
            &["ID", "TARGET", "VERDICT", "CHANGE"],
            items(get(view, "recent"))
                .iter()
                .map(|c| vec![jsv::cell(get(c, "id")), head(safe(get(c, "target")), 20), jsv::cell(get(c, "verdict")), head(safe(get(c, "change")), 60)])
                .collect(),
        ));
    }
    lines.join("\n")
}

/// A row of the upkeep runs table, its changes cut at `cut`.
fn upkeep_row(r: &Value, cut: usize) -> Vec<String> {
    vec![
        safe(Some(jsv::or(get(r, "promoteId"), &json!("-")))),
        safe(Some(jsv::or(get(r, "passId"), &json!("")))),
        safe(Some(jsv::or(get(r, "status"), &json!("")))),
        if present(get(r, "cost")) { format!("${}", js::fixed(jsv::number(get(r, "cost")), 4)) } else { "-".to_owned() },
        minute_text(get(r, "at")),
        head(safe(Some(jsv::or(get(r, "summary"), &json!("")))), cut),
    ]
}

const WEEKDAYS: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/// The patch that --active-hours and --active-days make, from the hours the bot has now.
fn active_hours_patch(context: &Context, current: Option<&Value>) -> Result<Option<Value>> {
    let lowered = |name: &str| context.opt(name).map(|text| js::trim(text).to_lowercase());
    let (hours, days) = (lowered("active-hours"), lowered("active-days"));
    if hours.is_none() && days.is_none() {
        return Ok(None);
    }
    let Some(mut next) = current.filter(|current| yes(Some(current))).and_then(Value::as_object).cloned() else {
        return Err(usage("Update the computer running Botkins to set active hours."));
    };
    if let Some(hours) = &hours {
        if hours == "off" {
            next.insert("enabled".to_owned(), json!(false));
        } else {
            let mut parts = hours.split('-');
            let (from, to, rest) = (parts.next().unwrap_or(""), parts.next(), parts.next());
            let clock = Regex::new(r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$").map_err(|error| CliError::new(error.to_string()))?;
            let ok = rest.is_none() && clock.is_match(from) && to.is_some_and(|to| clock.is_match(to)) && Some(from) != to;
            if !ok {
                return Err(usage("--active-hours takes two different times, like 07:00-22:00, or off."));
            }
            next.insert("enabled".to_owned(), json!(true));
            next.insert("from".to_owned(), json!(from));
            next.insert("to".to_owned(), json!(to));
        }
    }
    if let Some(days) = &days {
        if days == "all" {
            next.shift_remove("days");
        } else {
            let mut selected: Vec<i64> =
                days.split(',').map(|day| WEEKDAYS.iter().position(|name| *name == js::trim(day)).map_or(-1, |at| at as i64)).collect();
            if selected.contains(&-1) {
                return Err(usage("--active-days takes a list like mon,wed,fri or all."));
            }
            selected.sort_unstable();
            selected.dedup();
            next.insert("days".to_owned(), json!(selected));
        }
    }
    Ok(Some(json!({ "activeHours": Value::Object(next) })))
}

/// When the next check of the Proactive agent is.
fn check_time(status: &Value) -> std::result::Result<String, CliError> {
    let paused = get(status, "paused").and_then(Value::as_str);
    let reason = match paused {
        Some("active_hours") => Some("outside active hours"),
        Some("quiet_hours") => Some("quiet hours"),
        Some("off") => Some("turned off"),
        Some("busy") => Some("check in progress"),
        _ => None,
    };
    let next_at = get(status, "nextAt");
    if !yes(next_at) {
        return Ok(match reason {
            Some(reason) => format!("Paused ({reason})."),
            None => "No check scheduled.".to_owned(),
        });
    }
    let when = datefmt::weekday_clock(next_at, get(status, "zone")).map_err(CliError::new)?;
    Ok(format!(
        "{}{when} {}{}.",
        if reason.is_some() { "Paused until " } else { "Next check " },
        safe(get(status, "zone")),
        reason.map_or_else(String::new, |reason| format!(" ({reason})"))
    ))
}

/// A bot's Proactive agent as `bots proactive` shows it.
fn proactive_text(view: &Value) -> std::result::Result<String, CliError> {
    let enabled = yes(get(view, "enabled"));
    let mut lines = vec![format!(
        "{}: the Proactive agent is {}{}.",
        named(get(view, "name")),
        if enabled { "on" } else { "off" },
        if enabled && !yes(get(view, "computerOn")) {
            " but paused (the computer's switch is off: `botkins preferences set proactive.enabled on`)".to_owned()
        } else if enabled && !yes(get(view, "setUp")) {
            format!(" but not set up yet (`botkins bots proactive {} on` finishes its setup)", shell_word(&show(get(view, "name")), "<the word>"))
        } else {
            String::new()
        }
    )];
    let people = items(get(view, "people"));
    lines.push(format!(
        "Looks out for: {}.",
        if people.is_empty() {
            "nobody yet".to_owned()
        } else {
            people
                .iter()
                .map(|person| {
                    format!(
                        "{}{}{}",
                        named(get(person, "name")),
                        if yes(get(person, "on")) { "" } else { " (off)" },
                        if yes(get(person, "notify")) { "" } else { " (not notified)" }
                    )
                })
                .collect::<Vec<_>>()
                .join(", ")
        }
    ));
    lines.push(format!(
        "Checks for changes every {} minutes. {} Preferred alerts per day: {}.",
        show(get(view, "every")),
        if yes(get(view, "sweepHours")) {
            format!("Looks around its own sources every {} hours.", show(get(view, "sweepHours")))
        } else {
            "Never looks around its own sources.".to_owned()
        },
        show(get(view, "maxPerDay"))
    ));
    if let Some(hours) = get(view, "activeHours").filter(|hours| yes(Some(hours))) {
        let text = if yes(get(hours, "enabled")) {
            let days = match get(hours, "days") {
                Some(Value::Array(days)) => days
                    .iter()
                    .map(|day| jsv::number(Some(day)).abs().to_string().parse::<usize>().ok().and_then(|at| WEEKDAYS.get(at).copied()).unwrap_or(""))
                    .collect::<Vec<_>>()
                    .join(","),
                _ => "every day".to_owned(),
            };
            format!("{}-{} ({days})", safe(get(hours, "from")), safe(get(hours, "to")))
        } else {
            "off".to_owned()
        };
        lines.push(format!("Active hours: {text}."));
    }
    lines.push(format!(
        "Alerts go to {}. Watches: {}.",
        if get(view, "deliver") == Some(&json!("feed")) { "each person's Feed" } else { "its chat with each person" },
        if jsv::filled(get(view, "watch")) { jsv::join(items(get(view, "watch")), ", ") } else { "nothing".to_owned() }
    ));
    if yes(get(view, "nextReviewAt")) {
        lines.push(format!("Planned follow-up: {}", datefmt::date_time_of(get(view, "nextReviewAt"))));
    }
    if let Some(learning) = get(view, "learning").filter(|learning| yes(get(learning, "rated"))) {
        lines.push(format!("Rated suggestions: {}", show(get(learning, "rated"))));
        lines.extend(items(get(learning, "preferred")).iter().map(|r| format!("Preferred approach: {}", safe(Some(r)))));
        lines.extend(items(get(learning, "retired")).iter().map(|r| format!("Less helpful: {}", safe(Some(r)))));
    }
    if yes(get(view, "instructions")) {
        lines.push(format!("Rules: {}", head(collapse(&safe(get(view, "instructions"))), 200)));
    }
    if get(view, "pings").is_some() && enabled {
        lines.push(format!("Alerts today: {}.", show(get(view, "pings"))));
    }
    if yes(get(view, "checkStatus")) {
        lines.push(check_time(get(view, "checkStatus").unwrap_or(&Value::Null))?);
    }
    Ok(lines.join("\n"))
}

/// The text of a print that may fail (a time zone the service named wrongly): it is made only when it is shown.
fn made(context: &Context, make: impl FnOnce() -> std::result::Result<String, CliError>) -> Result<String> {
    if context.json { Ok(String::new()) } else { make() }
}

fn agent_line(agent: &Value) -> &'static str {
    if yes(get(agent, "added")) {
        "a bot already"
    } else if yes(get(agent, "problem")) {
        "can't be added"
    } else {
        "new"
    }
}

/// What bringing in the agents shows: each one's own words, as they will steer the bot.
fn agent_block(agents: &[&Value]) -> Vec<String> {
    let mut lines = Vec::new();
    for agent in agents {
        lines.push(format!("  {} ({})", named(get(agent, "name")), named(get(agent, "role"))));
        lines.push(format!(
            "      from {}{}",
            named(get(agent, "providerName")),
            if yes(get(agent, "file")) { format!(", the file {}", js::quoted(&safe(get(agent, "file")))) } else { String::new() }
        ));
        if yes(get(agent, "model")) {
            lines.push(format!("      model: {}", named(get(agent, "model"))));
        }
        if yes(get(agent, "missingModel")) {
            lines.push(format!(
                "      The agent names the model {}, which this account does not offer. The bot gets the default model.",
                named(get(agent, "missingModel"))
            ));
        }
        if yes(get(agent, "ownTools")) {
            lines.push("      The agent has its own tool settings. The bot does not take them over.".to_owned());
        }
        lines.push(format!("      Instructions ({}):", count(jsv::length(get(agent, "instructions")), "character")));
        lines.push(indent_value(get(agent, "instructions"), "        "));
    }
    lines
}

const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/// `days.map((day) => DAYS[day]).join(", ")`: a day that is no weekday is nothing.
fn day_names(days: Option<&Value>) -> String {
    items(days)
        .iter()
        .map(|day| {
            let at = jsv::number(Some(day));
            if at.fract() == 0.0 && at >= 0.0 { DAYS.get(at as usize).copied().unwrap_or("") } else { "" }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn bundle_lines(bundle: Option<&Value>) -> Vec<String> {
    let mut lines = Vec::new();
    for skill in items(field(bundle, "skills")) {
        lines.push(String::new());
        lines.push(format!("Skill for this bot: {}", named(get(skill, "name"))));
        lines.push(format!("  {}", named(get(skill, "description"))));
        lines.push(indent_value(get(skill, "instructions"), "  "));
    }
    for routine in items(field(bundle, "routines")) {
        let cadence = get(routine, "cadence");
        let kind = field(cadence, "kind").and_then(Value::as_str);
        let when = match kind {
            Some("weekly") => day_names(field(cadence, "days")),
            Some("weekdays") => "Weekdays".to_owned(),
            _ => "Daily".to_owned(),
        };
        lines.push(String::new());
        lines.push(format!("Paused routine: {}", named(get(routine, "name"))));
        lines.push(format!("  {when} at {} (host time)", safe(field(cadence, "time"))));
        lines.push(indent_value(get(routine, "instructions"), "  "));
    }
    lines
}

fn read_template(context: &Context, reference: &str) -> Result<Value> {
    match context.call("templates.get", [json!(reference)]) {
        Ok(found) => Ok(found),
        Err(error) if !reference.contains('@') => Err(error),
        Err(_) => context.call("templates.market", [json!(reference), json!(2)]),
    }
}

fn cadence_words(cadence: Option<&Value>) -> String {
    let kind = field(cadence, "kind").and_then(Value::as_str);
    match kind {
        Some("custom") => format!("cron {}", safe(field(cadence, "cron"))),
        Some("once") => format!("{} at {}", safe(field(cadence, "date")), safe(field(cadence, "time"))),
        _ => format!(
            "{} at {}",
            if kind == Some("weekly") {
                day_names(field(cadence, "days"))
            } else if kind == Some("weekdays") {
                "Weekdays".to_owned()
            } else {
                "Daily".to_owned()
            },
            safe(field(cadence, "time"))
        ),
    }
}

fn named_list(list: Option<&Value>) -> String {
    items(list).iter().map(|item| named(Some(item))).collect::<Vec<_>>().join(", ")
}

fn unmapped_lines(unmapped: Option<&Value>) -> Vec<String> {
    let mut lines = Vec::new();
    if jsv::filled(field(unmapped, "mcpServers")) {
        lines.push(String::new());
        lines.push(format!("Not on this computer, so the bot goes without them: MCP servers {}.", named_list(field(unmapped, "mcpServers"))));
    }
    if jsv::filled(field(unmapped, "projects")) {
        lines.push(String::new());
        lines.push(format!("No project here has these names, so the bot isn't given them: {}.", named_list(field(unmapped, "projects"))));
    }
    if jsv::filled(field(unmapped, "catalogSkills")) {
        lines.push(String::new());
        lines.push(format!("Marketplace skills to install yourself (`botkins marketplace`): {}.", named_list(field(unmapped, "catalogSkills"))));
    }
    lines
}

/// What `bots import-file` shows before it makes the bot: the words that will steer it, and each script in full.
fn agent_file_text(found: &Value) -> String {
    let mut lines = vec![
        "This file makes a new bot. Its words steer the bot:".to_owned(),
        String::new(),
        format!("  {}{}", named(get(found, "name")), if yes(get(found, "renamed")) { " (a bot has the file's name, so this one gets a number)" } else { "" }),
        format!("      Role: {}", named(get(found, "role"))),
    ];
    if yes(get(found, "summary")) {
        lines.push(format!("      About: {}", named(get(found, "summary"))));
    }
    if yes(get(found, "model")) {
        lines.push(format!("      Model: {}", named(get(found, "model"))));
    }
    if jsv::filled(get(found, "skills")) {
        lines.push(format!("      Skills of its own: {}", named_list(get(found, "skills"))));
    }
    if jsv::filled(get(found, "profileFiles")) {
        lines.push(format!(
            "      Profile files: {}{}",
            jsv::join(items(get(found, "profileFiles")), ", "),
            if yes(get(found, "userProfile")) { " (USER.md describes the person who exported it)" } else { "" }
        ));
    }
    if yes(get(found, "memory")) {
        lines.push("      Memory: yes".to_owned());
    }
    if jsv::filled(get(found, "mcpServers")) {
        lines.push(format!("      MCP servers it uses: {}", named_list(get(found, "mcpServers"))));
    }
    let projects = get(found, "projects");
    lines.push(format!(
        "      Projects: {}",
        if yes(field(projects, "all")) {
            "all".to_owned()
        } else if jsv::filled(field(projects, "names")) {
            named_list(field(projects, "names"))
        } else {
            "none".to_owned()
        }
    ));
    lines.push(format!("      Instructions ({}):", count(jsv::length(get(found, "instructions")), "character")));
    lines.push(indent_value(get(found, "instructions"), "        "));
    for routine in items(get(found, "routines")) {
        lines.push(String::new());
        lines.push(format!("Paused routine: {}", named(get(routine, "name"))));
        lines.push(format!("  {}", cadence_words(get(routine, "cadence"))));
        if yes(get(routine, "script")) {
            lines.push("  Script (runs on this computer, outside any sandbox):".to_owned());
            lines.push(indent_value(get(routine, "script"), "    "));
        }
    }
    lines.extend(unmapped_lines(get(found, "unmapped")));
    if let Some(differs) = get(found, "harnessDiffers").filter(|differs| yes(Some(differs))) {
        lines.push(String::new());
        lines.push(format!("It was made on a computer whose harness is {}. Here it is {}.", named(get(differs, "file")), named(get(differs, "here"))));
    }
    lines.join("\n")
}

fn template_text(template: &Value) -> String {
    let mut lines = vec![format!("{}   {}", named(get(template, "name")), show(get(template, "id"))), format!("Role: {}", named(get(template, "role")))];
    if yes(get(template, "summary")) {
        lines.push(format!("About: {}", named(get(template, "summary"))));
    }
    lines.push(format!(
        "From: {}",
        if get(template, "source") == Some(&json!("imported")) {
            format!("a file that was imported{}", if yes(get(template, "from")) { format!(" ({})", named(get(template, "from"))) } else { String::new() })
        } else {
            "a bot of this computer".to_owned()
        }
    ));
    if get(template, "instructions").is_some() {
        lines.push(String::new());
        lines.push("Instructions:".to_owned());
        lines.push(indent_value(get(template, "instructions"), "  "));
    }
    lines.extend(bundle_lines(get(template, "bundle")));
    lines.join("\n")
}

/// A marketplace template, as `templates show` and `templates use` show it.
fn market_text(template: &Value) -> String {
    let mut lines = vec![format!("{}   {}", named(get(template, "name")), show(get(template, "id"))), format!("Role: {}", named(get(template, "role")))];
    if yes(get(template, "summary")) {
        lines.push(format!("About: {}", named(get(template, "summary"))));
    }
    lines.push(format!(
        "From: {}{}{}{}",
        named(get(template, "marketplaceName")),
        if yes(get(template, "categoryName")) { format!(" · {}", show(get(template, "categoryName"))) } else { String::new() },
        if yes(get(template, "version")) { format!(" · v{}", named(get(template, "version"))) } else { String::new() },
        if yes(get(template, "builtIn")) { "" } else { " (someone else wrote these instructions: read them first)" }
    ));
    lines.push(String::new());
    lines.push("Instructions:".to_owned());
    lines.push(indent_value(get(template, "instructions"), "  "));
    lines.extend(bundle_lines(get(template, "bundle")));
    lines.join("\n")
}

fn bots_duplicate(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let copy = context.call("bots.duplicate", [json!(reference)])?;
    let text = format!(
        "Copied {} as {}. Change its name with `botkins bots edit {} --name <text>`.",
        named(field(get(&copy, "from"), "name")),
        named(get(&copy, "name")),
        bot_word(get(&copy, "name"))
    );
    context.print(&copy, text);
    Ok(Exit::OK)
}

fn bots_reload_tools(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let found = context.call("bots.reloadTools", [json!(reference)])?;
    context.print(&found, format!("Reloaded the tools of {}. Each chat reconnects at its next reply.", named(get(&found, "name"))));
    Ok(Exit::OK)
}

fn bots_order(context: &mut Context) -> Result<i32> {
    let list = if context.args.is_empty() { context.call("bots.list", [])? } else { context.call("bots.order", [json!(context.args)])? };
    context.print_with(&list, |bots| {
        let rows: Vec<Vec<String>> = items(Some(bots))
            .iter()
            .enumerate()
            .map(|(index, bot)| {
                vec![(index + 1).to_string(), format!("{}{}", named(get(bot, "name")), if index == 0 { " (primary)" } else { "" }), jsv::cell(get(bot, "id"))]
            })
            .collect();
        table(&["#", "NAME", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn bots_primary(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let bot = context.call("bots.primary", [json!(reference)])?;
    context.print(&bot, format!("{} is the primary bot now.", named(get(&bot, "name"))));
    Ok(Exit::OK)
}

fn bots_flags(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let pair = |context: &Context, on: &str, off: &str, flags: &str| -> Result<Option<bool>> {
        let (a, b) = (context.flag(on), context.flag(off));
        if a && b {
            return Err(usage(format!("Give {flags}, not both.")));
        }
        Ok(if a {
            Some(true)
        } else if b {
            Some(false)
        } else {
            None
        })
    };
    let pinned = pair(context, "pin", "unpin", "--pin or --unpin")?;
    let hidden = pair(context, "hide", "show", "--hide or --show")?;
    let teamwork = pair(context, "teamwork", "no-teamwork", "--teamwork or --no-teamwork")?;
    if context.opt("section").is_some() && context.flag("no-section") {
        return Err(usage("Give --section or --no-section, not both."));
    }
    let mut patch = Map::new();
    for (key, value) in [("pinned", pinned), ("hidden", hidden), ("teamwork", teamwork)] {
        if let Some(value) = value {
            patch.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(section) = context.opt("section") {
        patch.insert("section".to_owned(), json!(section));
    }
    if context.flag("no-section") {
        patch.insert("section".to_owned(), Value::Null);
    }
    let bot = if patch.is_empty() {
        context.call("bots.flags", [json!(reference)])?
    } else {
        context.call("bots.flags.set", [json!(reference), Value::Object(patch)])?
    };
    context.print_with(&bot, place_text);
    Ok(Exit::OK)
}

/// A number option of the Proactive agent: one to four digits.
fn number_option(context: &Context, flag: &str, what: &str, into: &mut Map) -> Result<()> {
    let Some(text) = context.opt(flag) else { return Ok(()) };
    let trimmed = js::trim(text);
    if trimmed.is_empty() || trimmed.len() > 4 || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(usage(format!("--{flag} takes a number of {what}.")));
    }
    into.insert(flag.to_owned(), json::number(js::parse_number(text)));
    Ok(())
}

fn on_off(context: &Context, flag: &str) -> Result<Option<bool>> {
    let Some(text) = context.opt(flag) else { return Ok(None) };
    match js::trim(text).to_lowercase().as_str() {
        "on" => Ok(Some(true)),
        "off" => Ok(Some(false)),
        _ => Err(usage(format!("--{flag} takes on or off."))),
    }
}

fn bots_proactive(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned();
    let word = context.args.get(1).cloned();
    let Some(reference) = reference.filter(|_| context.args.len() <= 2) else {
        return Err(usage("Name the bot (its name or id), and on or off to turn its agent on or off."));
    };
    if word.as_deref().is_some_and(|word| !["on", "off"].contains(&word.to_lowercase().as_str())) {
        return Err(usage("Say on or off, or leave it out."));
    }
    if context.opt("rules").is_some() && context.opt("rules-file").is_some() {
        return Err(usage("Give --rules or --rules-file, not both."));
    }
    let mut given = Map::new();
    number_option(context, "every", "minutes", &mut given)?;
    number_option(context, "look-around", "hours", &mut given)?;
    number_option(context, "max-alerts", "alerts", &mut given)?;
    let alerts = on_off(context, "alerts")?;
    let notify = on_off(context, "notify")?;
    if context.opt("person").is_some() && alerts.is_none() && notify.is_none() {
        return Err(usage("Give --alerts or --notify with --person."));
    }
    let mut people = Map::new();
    if let Some(add) = context.opt("add") {
        people.insert(add.to_owned(), json!({ "on": true }));
    }
    if let Some(remove) = context.opt("remove") {
        people.insert(remove.to_owned(), Value::Null);
    }
    if alerts.is_some() || notify.is_some() {
        let mut own = Map::new();
        if let Some(alerts) = alerts {
            own.insert("on".to_owned(), json!(alerts));
        }
        if let Some(notify) = notify {
            own.insert("notify".to_owned(), json!(notify));
        }
        people.insert(context.opt("person").unwrap_or("owner").to_owned(), Value::Object(own));
    }
    let before = context.call("bots.proactive", [json!(reference)])?;
    let turning_on = word.as_deref().is_some_and(|word| word.to_lowercase() == "on");
    // `on` stands for the setup steps of the app: the bot is set up, and looks out for the owner when it looks out for nobody.
    if turning_on && !jsv::filled(get(&before, "people")) && people.is_empty() {
        people.insert("owner".to_owned(), json!({ "on": true }));
    }
    let mut patch = Map::new();
    if word.is_some() {
        patch.insert("enabled".to_owned(), json!(turning_on));
    }
    if turning_on && !yes(get(&before, "setUp")) {
        patch.insert("setUp".to_owned(), json!(true));
    }
    if !people.is_empty() {
        patch.insert("people".to_owned(), Value::Object(people));
    }
    for (flag, key) in [("every", "every"), ("look-around", "sweepHours"), ("max-alerts", "maxPerDay")] {
        if let Some(value) = given.get(flag) {
            patch.insert(key.to_owned(), value.clone());
        }
    }
    if let Some(Value::Object(hours)) = active_hours_patch(context, get(&before, "activeHours"))? {
        patch.extend(hours);
    }
    if let Some(deliver) = context.opt("deliver") {
        patch.insert("deliver".to_owned(), json!(js::trim(deliver).to_lowercase()));
    }
    if let Some(watch) = context.opt("watch") {
        let list: Vec<Value> = if js::trim(watch).to_lowercase() == "none" {
            Vec::new()
        } else {
            watch.split(',').map(|item| js::trim(item).to_lowercase()).filter(|item| !item.is_empty()).map(Value::from).collect()
        };
        patch.insert("watch".to_owned(), Value::Array(list));
    }
    if let Some(rules) = context.opt("rules") {
        patch.insert("instructions".to_owned(), json!(rules));
    }
    let rules_file = context.opt("rules-file").map(str::to_owned);
    if let Some(path) = &rules_file {
        let text = file_text(context, path, "file")?;
        let text = text.strip_suffix('\n').map_or(text.as_str(), |rest| rest.strip_suffix('\r').unwrap_or(rest)).to_owned();
        patch.insert("instructions".to_owned(), json!(text));
    }
    stdin_means_yes(context, rules_file.as_deref())?;
    if context.flag("reset") && !patch.is_empty() {
        return Err(usage("Give --reset alone, or the settings to change."));
    }
    let mut agreed = false;
    if (get_bool(&patch, "enabled") == Some(true) && !yes(get(&before, "enabled"))) || get_bool(&patch, "setUp") == Some(true) {
        shown(
            context,
            &format!(
                "Turning on a bot's Proactive agent lets {} wake on its own, read what its tools reach (such as your inbox and calendar) and message you, with nobody watching. Each wake uses the model.",
                named(get(&before, "name"))
            ),
        );
        if !confirm(context, &format!("Turn on the Proactive agent for {}?", named(get(&before, "name"))))? {
            return Ok(Exit::FAILED);
        }
        agreed = true;
    }
    let view = if context.flag("reset") {
        context.call("bots.proactive.set", [json!(reference), Value::Null])?
    } else if !patch.is_empty() {
        let mut args = vec![json!(reference), Value::Object(patch)];
        if agreed {
            args.push(json!({ "agreed": true }));
        }
        context.call_with("bots.proactive.set", args)?
    } else {
        before
    };
    let text = made(context, || proactive_text(&view))?;
    context.print(&view, text);
    Ok(Exit::OK)
}

fn get_bool(map: &Map, key: &str) -> Option<bool> {
    map.get(key).and_then(Value::as_bool)
}

fn bots_alert(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned();
    let alert = context.args.get(1).cloned();
    let action = context.args.get(2).cloned();
    let Some(reference) = reference.filter(|_| context.args.len() <= 3 && !(alert.is_some() && action.is_none())) else {
        return Err(usage("Name the bot. To act on an alert, give its id and take, alternative or later."));
    };
    let Some(alert) = alert else {
        let view = context.call("bots.proactive", [json!(reference)])?;
        let alerts = get(&view, "alerts").cloned().unwrap_or(Value::Null);
        let text = made(context, || {
            let list = items(Some(&alerts));
            if list.is_empty() {
                return Ok(format!("{} has sent you no alert lately.", named(get(&view, "name"))));
            }
            let rows: Vec<Vec<String>> = list
                .iter()
                .map(|entry| {
                    let chosen = if present(get(entry, "selected")) { get(entry, "selected") } else { get(entry, "chosen") };
                    vec![
                        jsv::cell(get(entry, "runId")),
                        datefmt::date_time_of(get(entry, "at")),
                        if yes(get(entry, "offer")) { safe(get(entry, "offer")) } else { "-".to_owned() },
                        if yes(get(entry, "alternative")) { safe(get(entry, "alternative")) } else { "-".to_owned() },
                        if present(chosen) { jsv::cell(chosen) } else { "-".to_owned() },
                    ]
                })
                .collect();
            Ok(table(&["ALERT", "SENT", "TAKE", "ALTERNATIVE", "CHOSEN"], &rows))
        })?;
        context.print(&alerts, text);
        return Ok(Exit::OK);
    };
    let chosen = action.unwrap_or_default().to_lowercase();
    if !["take", "alternative", "later"].contains(&chosen.as_str()) {
        return Err(usage("Say take, alternative or later."));
    }
    let done = context.call("bots.proactive.act", [json!(reference), json!(alert), json!(chosen)])?;
    let text = if chosen != "later" {
        format!("{} is taking care of it in chat {}. Its tools ask for approval as usual.", named(get(&done, "name")), show(get(&done, "chatId")))
    } else {
        format!("{} will hold this topic for a day.", named(get(&done, "name")))
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn source_label(source: Option<&Value>, fallback: &str) -> String {
    if yes(field(source, "chatTitle")) {
        return format!("chat: {}", show(field(source, "chatTitle")));
    }
    let note = field(source, "note");
    if present(note) {
        return show(note);
    }
    let kind = field(source, "type");
    if present(kind) { show(kind) } else { fallback.to_owned() }
}

fn bots_memory(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let modes = [
        opt(context, "file").is_some(),
        context.flag("clear"),
        context.flag("history"),
        opt(context, "search").is_some(),
        opt(context, "explain").is_some(),
        opt(context, "forget").is_some(),
        opt(context, "undo").is_some(),
        opt(context, "share").is_some(),
        opt(context, "import-summary").is_some(),
        opt(context, "import-zip").is_some(),
        context.flag("import-connectors"),
        opt(context, "import-cancel").is_some(),
    ]
    .into_iter()
    .filter(|set| *set)
    .count();
    if modes > 1 {
        return Err(usage("Give only one memory action at a time."));
    }
    if let Some(target) = opt(context, "import-cancel") {
        let target = js::trim(&target).to_owned();
        if target.is_empty() {
            return Err(usage("Give the import or operation id to cancel."));
        }
        let done = context.call("bots.memory.import.cancel", [json!(reference), json!(target)])?;
        context.print(&done, format!("Cancelled import {} for {}.", safe(get(&done, "targetId")), named(get(&done, "name"))));
        return Ok(Exit::OK);
    }
    if context.flag("import-connectors") {
        let status = context.call("bots.memory.import.connectors", [json!(reference)])?;
        let names: Vec<String> = items(get(&status, "mail")).iter().chain(items(get(&status, "calendar")).iter()).map(|name| safe(Some(name))).collect();
        let model_note = if yes(get(&status, "modelLabel")) { format!(" Extraction model: {}.", safe(get(&status, "modelLabel"))) } else { String::new() };
        let text = if !yes(get(&status, "available")) {
            format!("No mail or calendar connectors are enabled for {}.{model_note}", named(get(&status, "name")))
        } else {
            format!(
                "Available for 30-day scan on {}: {}.{model_note} Run and review the scan in the Botkins desktop or phone app (Bot > Memory > Import).",
                named(get(&status, "name")),
                names.join(", ")
            )
        };
        context.print(&status, text);
        return Ok(Exit::OK);
    }
    if opt(context, "import-summary").is_some() || opt(context, "import-zip").is_some() {
        return memory_import_preview(context, &reference);
    }
    if context.flag("history") {
        let mut query = Map::new();
        if let Some(kind) = opt(context, "kind").filter(|kind| !kind.is_empty()) {
            query.insert("kind".to_owned(), json!(kind));
        }
        let res = context.call("bots.memory.history", [json!(reference), Value::Object(query)])?;
        context.print_with(&res, |h| {
            let entries = items(get(h, "entries"));
            if entries.is_empty() {
                return format!("{} has no memory history yet.", named(get(h, "name")));
            }
            table_of(
                &["ID", "KIND", "STATUS", "CONF", "SOURCE", "TEXT"],
                entries
                    .iter()
                    .map(|e| {
                        vec![
                            safe(get(e, "id")),
                            safe(get(e, "kind")),
                            safe(get(e, "status")),
                            if present(get(e, "confidence")) { fixed2(get(e, "confidence")) } else { "-".to_owned() },
                            head(crate::shared::safe(&source_label(get(e, "source"), "")), 32),
                            head(safe(get(e, "text")), 64),
                        ]
                    })
                    .collect(),
            )
        });
        return Ok(Exit::OK);
    }
    if let Some(query) = opt(context, "search") {
        let mut request = Map::new();
        request.insert("query".to_owned(), json!(query));
        if let Some(kind) = opt(context, "kind").filter(|kind| !kind.is_empty()) {
            request.insert("kind".to_owned(), json!(kind));
        }
        let res = context.call("bots.memory.search", [json!(reference), Value::Object(request)])?;
        context.print_with(&res, |r| {
            let entries = items(get(r, "entries"));
            if entries.is_empty() {
                return format!("No memories matched for {}.", named(get(r, "name")));
            }
            table_of(
                &["ID", "STORE", "KIND", "CONF", "SOURCE", "TEXT"],
                entries
                    .iter()
                    .map(|e| {
                        vec![
                            safe(get(e, "id")),
                            safe(get(e, "store")),
                            safe(get(e, "kind")),
                            if present(get(e, "confidence")) { fixed2(get(e, "confidence")) } else { "-".to_owned() },
                            head(crate::shared::safe(&source_label(get(e, "source"), "")), 32),
                            head(safe(get(e, "text")), 64),
                        ]
                    })
                    .collect(),
            )
        });
        return Ok(Exit::OK);
    }
    if let Some(explain) = opt(context, "explain") {
        let target = js::trim(&explain).to_owned();
        let by_id = Regex::new(r"^(mem|day|ppl)_").map_err(|error| CliError::new(error.to_string()))?.is_match(&target);
        let request = if by_id { json!({ "id": target }) } else { json!({ "query": target }) };
        let res = context.call("bots.memory.explain", [json!(reference), request])?;
        context.print_with(&res, |r| {
            let entries = items(get(r, "entries"));
            if entries.is_empty() {
                return format!("No matching memory to explain for {}.", named(get(r, "name")));
            }
            entries
                .iter()
                .map(|e| {
                    let confidence = js::fixed(jsv::number(Some(jsv::or(get(e, "confidence"), &json!(0)))), 2);
                    let mut lines = vec![
                        format!("{} [{}, {}, conf={confidence}]: {}", safe(get(e, "id")), safe(get(e, "kind")), safe(get(e, "status")), safe(get(e, "text"))),
                        format!("  Source: {}", crate::shared::safe(&source_label(get(e, "source"), "unknown"))),
                    ];
                    if jsv::length(get(e, "chain")) > 1 {
                        lines.push("  History chain:".to_owned());
                        for step in items(get(e, "chain")) {
                            lines.push(format!(
                                "    - {}: {} ({})",
                                safe(get(step, "id")),
                                safe(get(step, "text")),
                                crate::shared::safe(&source_label(get(step, "source"), "unknown"))
                            ));
                        }
                    }
                    lines.join("\n")
                })
                .collect::<Vec<_>>()
                .join("\n\n")
        });
        return Ok(Exit::OK);
    }
    if let Some(forget) = opt(context, "forget") {
        let entry = js::trim(&forget).to_owned();
        if !confirm(context, &format!("Forget memory entry {} (restorable for 30 days)?", crate::shared::safe(&entry)))? {
            return Ok(Exit::FAILED);
        }
        let res = context.call("bots.memory.forget", [json!(reference), json!(entry)])?;
        context.print(&res, format!("Forgotten {} for {} (restorable for 30 days).", safe(get(&res, "id")), named(get(&res, "name"))));
        return Ok(Exit::OK);
    }
    if let Some(undo) = opt(context, "undo") {
        let entry = js::trim(&undo).to_owned();
        let res = context.call("bots.memory.undoForget", [json!(reference), json!(entry)])?;
        context.print(&res, format!("Restored {} for {}.", safe(get(&res, "entryId")), named(get(&res, "name"))));
        return Ok(Exit::OK);
    }
    if let Some(share) = opt(context, "share") {
        let value = js::trim(&share).to_lowercase();
        if !["default", "on", "off"].contains(&value.as_str()) {
            return Err(usage("Choose default, on, or off for --share."));
        }
        let res = context.call("bots.memory.share", [json!(reference), if value == "default" { Value::Null } else { json!(value) }])?;
        context.print(&res, format!("Memory sharing for {}: {}.", named(get(&res, "name")), show_or(get(&res, "continuityShare"), "host default")));
        return Ok(Exit::OK);
    }
    let before = context.call("bots.memory", [json!(reference)])?;
    let file = opt(context, "file");
    if file.is_none() && !context.flag("clear") {
        context.print_with(&before, |memory| {
            let text = show(get(memory, "text"));
            if js::trim(&text).is_empty() { format!("{} has no memory yet.", named(get(memory, "name"))) } else { safe_lines(text.trim_end_matches('\n')) }
        });
        return Ok(Exit::OK);
    }
    stdin_means_yes(context, file.as_deref())?;
    let text = if context.flag("clear") { String::new() } else { file_text(context, file.as_deref().unwrap_or("-"), "file")? };
    // A memory with nothing in it loses nothing; one with text is replaced for good.
    if yes(get(&before, "characters")) {
        let trimmed = js::trim(&text);
        let with = if trimmed.is_empty() { "nothing".to_owned() } else { count(js::len(trimmed), "character") };
        if !confirm(
            context,
            &format!("Replace the memory of {} ({}) with {with}?", named(get(&before, "name")), count_of(get(&before, "characters"), "character")),
        )? {
            return Ok(Exit::FAILED);
        }
    }
    let done = context.call("bots.memory.set", [json!(reference), json!(text)])?;
    let shown = if yes(get(&done, "characters")) {
        format!("Saved the memory of {} ({}).", named(get(&done, "name")), count_of(get(&done, "characters"), "character"))
    } else {
        format!("The memory of {} is clear.", named(get(&done, "name")))
    };
    context.print(&done, shown);
    Ok(Exit::OK)
}

/// `bots memory --import-summary|--import-zip`: a read-only preview of the candidate memories.
fn memory_import_preview(context: &mut Context, reference: &str) -> Result<i32> {
    if context.flag("yes") {
        return Err(usage("CLI memory import is preview-only. Review and save imported memories in the Botkins desktop or phone app (Bot > Memory > Import)."));
    }
    let input = if let Some(path) = context.opt("import-summary").map(str::to_owned) {
        let text = file_text(context, &path, "summary")?;
        json!({ "mode": "summary", "text": text, "background": true })
    } else {
        let provider = match context.opt("provider") {
            Some(provider) if !provider.is_empty() => js::trim(provider).to_lowercase(),
            _ => "auto".to_owned(),
        };
        if !["auto", "chatgpt", "claude", "gemini"].contains(&provider.as_str()) {
            return Err(usage("Choose auto, chatgpt, claude, or gemini for --provider."));
        }
        json!({ "mode": "zip", "path": context.opt("import-zip").unwrap_or_default(), "provider": provider, "background": true })
    };
    let mut parsed = context.call("bots.memory.import.parse", [json!(reference), input])?;
    if yes(get(&parsed, "pending")) && yes(get(&parsed, "operationId")) {
        let operation = get(&parsed, "operationId").cloned().unwrap_or(Value::Null);
        loop {
            let status = context.call("bots.memory.import.status", [json!(reference), operation.clone()])?;
            let state = get(&status, "status").and_then(Value::as_str);
            if state == Some("ready") && yes(get(&status, "result")) {
                let mut merged = Map::new();
                for key in ["id", "name"] {
                    if let Some(value) = get(&status, key) {
                        merged.insert(key.to_owned(), value.clone());
                    }
                }
                if let Some(Value::Object(result)) = get(&status, "result") {
                    merged.extend(result.clone());
                }
                parsed = Value::Object(merged);
                break;
            }
            if state == Some("error") {
                let why = get(&status, "error").filter(|why| yes(Some(why))).map_or_else(|| "Import preview failed.".to_owned(), |why| show(Some(why)));
                return Err(CliError::exit(why, Exit::FAILED, None));
            }
            if state == Some("cancelled") || state == Some("missing") {
                return Err(CliError::exit("Import preview was cancelled.", Exit::FAILED, None));
            }
            std::thread::sleep(Duration::from_millis(250));
        }
    }
    // Preview-only over CLI: discard the temporary session at once so nothing lingers or can be confirmed via the socket.
    if yes(get(&parsed, "importId")) {
        let _ = context.call("bots.memory.import.cancel", [json!(reference), get(&parsed, "importId").cloned().unwrap_or(Value::Null)]);
    }
    context.print_with(&parsed, |p| {
        let candidates = items(get(p, "candidates"));
        if candidates.is_empty() {
            return if yes(get(p, "emptyReason")) {
                show(get(p, "emptyReason"))
            } else {
                format!("No new candidate memories found for {}.", named(get(p, "name")))
            };
        }
        let mut lines =
            vec![format!("Preview for {} (provider: {}, read-only preview, nothing saved)", named(get(p, "name")), safe(get(p, "provider"))), String::new()];
        for c in candidates {
            let source = get(c, "source").filter(|source| yes(Some(source)));
            let src = match source {
                Some(source) if yes(get(source, "file")) => {
                    format!(
                        "{}:{}{}",
                        show(get(source, "provider")),
                        show(get(source, "file")),
                        if yes(get(source, "line")) { format!(":{}", show(get(source, "line"))) } else { String::new() }
                    )
                }
                Some(source) => {
                    if yes(get(source, "provider")) {
                        show(get(source, "provider"))
                    } else {
                        String::new()
                    }
                }
                None => String::new(),
            };
            lines.push(format!("[{}] ({} / {}) [{}]", safe(get(c, "id")), safe(get(c, "group")), safe(get(c, "kind")), crate::shared::safe(&src)));
            lines.push(format!("  Text: {}", safe(get(c, "text"))));
            if let Some(person) = get(c, "person").filter(|person| yes(Some(person))) {
                let mut meta = vec![format!("name={}", safe(get(person, "name")))];
                if yes(get(person, "relation")) {
                    meta.push(format!("relation={}", safe(get(person, "relation"))));
                }
                if jsv::filled(get(person, "aliases")) {
                    meta.push(format!("aliases={}", items(get(person, "aliases")).iter().map(|alias| safe(Some(alias))).collect::<Vec<_>>().join(", ")));
                }
                lines.push(format!("  Person: {}", meta.join(" | ")));
            }
        }
        lines.push(String::new());
        lines.push("To review and save imported memories, open Bot > Memory > Import in the Botkins desktop or phone app.".to_owned());
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn bots_profile(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() || context.args.len() > 2 {
        return Err(usage("Name the bot (its name or id), and a profile file to show or replace."));
    }
    let reference = context.args[0].clone();
    let name = context.args.get(1).cloned();
    let file = context.opt("file").map(str::to_owned);
    let view = context.call("bots.profile", [json!(reference)])?;
    let Some(name) = name else {
        if file.is_some() {
            return Err(usage("Name the profile file to replace."));
        }
        context.print_with(&view, |v| {
            let rows: Vec<Vec<String>> = items(get(v, "files"))
                .iter()
                .map(|f| {
                    vec![
                        jsv::cell(get(f, "file")),
                        if yes(get(f, "error")) { "can't be read".to_owned() } else { jsv::length(get(f, "text")).to_string() },
                        safe(get(f, "purpose")),
                    ]
                })
                .collect();
            table(&["FILE", "CHARACTERS", "FOR"], &rows)
        });
        return Ok(Exit::OK);
    };
    let held = items(get(&view, "files")).iter().find(|f| show(get(f, "file")).to_lowercase() == name.to_lowercase()).cloned();
    let Some(held) = held else {
        return Err(usage(format!(
            "Choose a profile file: {}.",
            items(get(&view, "files")).iter().map(|f| show(get(f, "file"))).collect::<Vec<_>>().join(", ")
        )));
    };
    if yes(get(&held, "error")) {
        return Err(CliError::new(show(get(&held, "error"))));
    }
    let Some(path) = file else {
        let mut shown_file = Map::new();
        for (key, value) in [("id", get(&view, "id")), ("name", get(&view, "name")), ("file", get(&held, "file")), ("text", get(&held, "text"))] {
            if let Some(value) = value {
                shown_file.insert(key.to_owned(), value.clone());
            }
        }
        context.print_with(&Value::Object(shown_file), |f| {
            let text = show(get(f, "text"));
            if js::trim(&text).is_empty() {
                format!("{} has no {} yet.", named(get(f, "name")), show(get(f, "file")))
            } else {
                safe_lines(text.trim_end_matches('\n'))
            }
        });
        return Ok(Exit::OK);
    };
    stdin_means_yes(context, Some(&path))?;
    let text = file_text(context, &path, "file")?;
    let held_text = show(get(&held, "text"));
    if !js::trim(&held_text).is_empty()
        && !confirm(
            context,
            &format!(
                "Replace {} of {} ({}) with {}?",
                show(get(&held, "file")),
                named(get(&view, "name")),
                count(js::len(&held_text), "character"),
                count(js::len(&text), "character")
            ),
        )?
    {
        return Ok(Exit::FAILED);
    }
    let done = context.call(
        "bots.profile.set",
        [json!(reference), get(&held, "file").cloned().unwrap_or(Value::Null), get(&held, "text").cloned().unwrap_or(Value::Null), json!(text)],
    )?;
    context.print(&done, format!("Saved {} of {} ({}).", show(get(&done, "file")), named(get(&done, "name")), count_of(get(&done, "characters"), "character")));
    Ok(Exit::OK)
}

fn bots_traces(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let truthy = |name: &str| context.opt(name).filter(|value| !value.is_empty()).map(str::to_owned);
    let (run, card, topic, since, until, limit) = (truthy("run"), truthy("card"), truthy("topic"), truthy("since"), truthy("until"), truthy("limit"));
    if let (Some(run), None, None, None, None, None) = (&run, &card, &topic, &since, &until, &limit) {
        let trace = context.call("bots.trace", [json!(reference), json!(run)])?;
        context.print_with(&trace, trace_text);
        return Ok(Exit::OK);
    }
    let mut query = Map::new();
    for (key, value) in [("runId", &run), ("cardId", &card), ("topic", &topic), ("since", &since), ("until", &until)] {
        if let Some(value) = value {
            query.insert(key.to_owned(), json!(value));
        }
    }
    if let Some(text) = context.opt("limit") {
        let n = js::parse_number(js::trim(text));
        if !(n.is_finite() && n.fract() == 0.0 && (1.0..=50.0).contains(&n)) {
            return Err(usage("--limit must be a whole number from 1 to 50."));
        }
        query.insert("limit".to_owned(), json::number(n));
    }
    let result = context.call("bots.traces", [json!(reference), Value::Object(query)])?;
    context.print_with(&result, |data| {
        let traces = items(get(data, "traces"));
        if traces.is_empty() {
            return "No matching proactive traces.".to_owned();
        }
        let rows: Vec<Vec<String>> = traces
            .iter()
            .map(|entry| {
                let sources = items(get(entry, "sources")).iter().map(|s| safe(get(s, "tool"))).collect::<Vec<_>>().join(", ");
                let filters = items(get(entry, "filters"))
                    .iter()
                    .map(|f| {
                        format!(
                            "{}:{}{}",
                            show(get(f, "name")),
                            show(get(f, "result")),
                            if yes(get(f, "detailCode")) { format!(":{}", safe(get(f, "detailCode"))) } else { String::new() }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join(", ");
                let to = field(get(entry, "delivery"), "to");
                vec![
                    jsv::cell(Some(jsv::or(get(entry, "observedAt"), jsv::or(get(entry, "createdAt"), &json!(""))))),
                    jsv::cell(get(entry, "outcome")),
                    jsv::cell(get(entry, "wakeReason")),
                    if sources.is_empty() { "-".to_owned() } else { sources },
                    if filters.is_empty() { "-".to_owned() } else { filters },
                    if yes(to) { show(to) } else { "-".to_owned() },
                    if yes(get(entry, "runId")) { show(get(entry, "runId")) } else { show(get(entry, "id")) },
                ]
            })
            .collect();
        table(&["TIME", "OUTCOME", "WAKE", "SOURCES", "FILTERS", "DELIVERY", "RUN OR TRACE"], &rows)
    });
    Ok(Exit::OK)
}

/// One proactive trace in full.
fn trace_text(entry: &Value) -> String {
    if !yes(Some(entry)) {
        return "No proactive trace found for that run.".to_owned();
    }
    let mut lines = vec![format!(
        "{}  {}  {}  ({})",
        show(get(entry, "id")),
        show_or(get(entry, "observedAt"), &show_or(get(entry, "createdAt"), "")),
        show(get(entry, "outcome")),
        show(get(entry, "wakeReason"))
    )];
    if yes(get(entry, "topic")) {
        lines.push(format!("Topic: {}", safe(get(entry, "topic"))));
    }
    let sources = items(get(entry, "sources"));
    lines.push(format!(
        "Sources: {}",
        if sources.is_empty() { "none".to_owned() } else { sources.iter().map(|s| safe(get(s, "tool"))).collect::<Vec<_>>().join(", ") }
    ));
    lines.push(format!("Candidates: {}", jsv::length(get(entry, "candidates"))));
    if let Some(to) = field(get(entry, "delivery"), "to").filter(|to| yes(Some(to))) {
        lines.push(format!("Delivered to: {}", safe(Some(to))));
    }
    if jsv::filled(get(entry, "filters")) {
        lines.push(format!(
            "Filters: {}",
            items(get(entry, "filters"))
                .iter()
                .map(|f| format!(
                    "{}={}{}{}",
                    show(get(f, "name")),
                    show(get(f, "result")),
                    if yes(get(f, "reason")) { format!("({})", safe(get(f, "reason"))) } else { String::new() },
                    if yes(get(f, "detailCode")) { format!(": {}", safe(get(f, "detailCode"))) } else { String::new() }
                ))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    for c in items(get(entry, "candidates")) {
        let mut parts = vec![safe(get(c, "status"))];
        for key in ["detailCode", "title", "body"] {
            if yes(get(c, key)) {
                parts.push(safe(get(c, key)));
            }
        }
        lines.push(parts.join(": "));
    }
    lines.into_iter().filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

fn bots_voice_context(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the bot (its name or id)."));
    }
    let method = if context.flag("rebuild") { "bots.voiceContext.rebuild" } else { "bots.voiceContext" };
    let result = context.call(method, [json!(context.args[0])])?;
    context.print_with(&result, |v| {
        if yes(get(v, "body")) { safe_lines(&show(get(v, "body"))) } else { format!("{} has no compiled voice digest yet.", named(get(v, "name"))) }
    });
    Ok(Exit::OK)
}

/// The learned skill of a bot that a command names, or the sentence that says there is none.
fn learned_skill(before: &Value, name: &str, reference: &str) -> Result<Value> {
    let _ = reference;
    items(get(before, "learnedSkills"))
        .iter()
        .find(|skill| get(skill, "name").and_then(Value::as_str) == Some(name))
        .cloned()
        .ok_or_else(|| usage(format!("{} has no learned skill named {}.", named(get(before, "name")), crate::shared::safe(name))))
}

fn bots_learning(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    if context.flag("on") && context.flag("off") {
        return Err(usage("Give --on or --off, not both."));
    }
    if opt(context, "feed").is_some_and(|feed| !["on", "off"].contains(&feed.as_str())) {
        return Err(usage("--feed is on or off."));
    }
    if opt(context, "upkeep").is_some_and(|upkeep| !["on", "off"].contains(&upkeep.as_str())) {
        return Err(usage("--upkeep is on or off."));
    }
    let skill_flags: Vec<&str> =
        ["keep-skill", "retire-skill", "restore-skill", "forget-skill"].into_iter().filter(|flag| context.opt(flag).is_some()).collect();
    if skill_flags.len() > 1 {
        return Err(usage("Give only one of --keep-skill, --retire-skill, --restore-skill or --forget-skill at a time."));
    }
    if let Some(undo) = opt(context, "undo") {
        let id = js::trim(&undo).to_owned();
        if id.is_empty() {
            return Err(usage("Give the promoteId of the upkeep run to undo."));
        }
        let view = context.call("bots.upkeep", [json!(reference)])?;
        if !items(get(&view, "runs")).iter().any(|r| get(r, "promoteId").and_then(Value::as_str) == Some(id.as_str())) {
            let who = match get(&view, "name") {
                Some(name) if !name.is_null() => named(Some(name)),
                _ => named(Some(&json!(reference))),
            };
            return Err(usage(format!("No upkeep run {} was found for {who}.", crate::shared::safe(&id))));
        }
        if !confirm(context, &format!("Undo upkeep run {}?", crate::shared::safe(&id)))? {
            return Ok(Exit::FAILED);
        }
        let res = context.call("bots.upkeep.undo", [json!(id)])?;
        let text = if yes(get(&res, "ok")) {
            format!("Undid upkeep run {}.", safe(Some(jsv::or(get(&res, "promoteId"), &json!(id)))))
        } else {
            format!("Could not undo {}: {}.", crate::shared::safe(&id), safe(Some(jsv::or(get(&res, "reason"), &json!("unknown error")))))
        };
        context.print(&res, text);
        return Ok(Exit::OK);
    }
    if let Some(undo) = opt(context, "undo-change") {
        let id = js::trim(&undo).to_owned();
        let before = context.call("bots.learning", [json!(reference)])?;
        let entry = items(get(&before, "history")).iter().find(|h| get(h, "id").and_then(Value::as_str) == Some(id.as_str())).cloned();
        if get(&before, "history").is_none_or(|history| !yes(Some(history))) {
            return Err(usage("Learning history isn't available on this computer yet."));
        }
        let who = match get(&before, "name") {
            Some(name) if !name.is_null() => named(Some(name)),
            _ => named(Some(&json!(reference))),
        };
        let Some(entry) = entry else {
            return Err(usage(format!("No learned change {} was found for {who}. See --history.", crate::shared::safe(&id))));
        };
        if !confirm(
            context,
            &format!("Undo “{}” for {}? Only what was learned is taken back.", head(safe(get(&entry, "change")), 80), named(get(&before, "name"))),
        )? {
            return Ok(Exit::FAILED);
        }
        let view = context.call("bots.learning.set", [json!(reference), json!({ "undo": id })])?;
        context.print_with(&view, |v| {
            let reverted = items(get(v, "history")).iter().find(|h| get(h, "id").and_then(Value::as_str) == Some(id.as_str())).and_then(|h| get(h, "status"))
                == Some(&json!("reverted"));
            if reverted { format!("Undid {}.", crate::shared::safe(&id)) } else { learning_text(v) }
        });
        return Ok(Exit::OK);
    }
    if context.flag("history") {
        let view = context.call("bots.learning", [json!(reference)])?;
        if get(&view, "history").is_none_or(|history| !yes(Some(history))) {
            return Err(usage("Learning history isn't available on this computer yet."));
        }
        context.print_with(&view, |v| {
            let history = items(get(v, "history"));
            if history.is_empty() {
                return "Nothing learned yet.".to_owned();
            }
            table_of(
                &["CHANGE ID", "WHEN", "STATUS", "UNDO", "CHANGE", "WHY"],
                history
                    .iter()
                    .map(|h| {
                        vec![
                            safe(get(h, "id")),
                            minute_text(get(h, "at")),
                            safe(get(h, "status")),
                            (if yes(get(h, "canUndo")) { "yes" } else { "-" }).to_owned(),
                            head(safe(get(h, "change")), 50),
                            head(safe(Some(jsv::or(get(h, "why"), &json!("")))), 50),
                        ]
                    })
                    .collect(),
            )
        });
        return Ok(Exit::OK);
    }
    if context.flag("stop") {
        let res = context.call("bots.upkeep.stop", [json!(reference)])?;
        let who = match get(&res, "name") {
            Some(name) if !name.is_null() => named(Some(name)),
            _ => named(Some(&json!(reference))),
        };
        let text = if jsv::filled(get(&res, "stopped")) {
            format!("Stopped the active upkeep pass for {who}.")
        } else {
            format!("No background upkeep pass is currently running for {who}.")
        };
        context.print(&res, text);
        return Ok(Exit::OK);
    }
    if context.flag("runs") {
        let view = context.call("bots.upkeep", [json!(reference)])?;
        context.print_with(&view, |v| {
            let runs = items(get(v, "runs"));
            if runs.is_empty() {
                return "No background upkeep runs yet.".to_owned();
            }
            table_of(&["PROMOTE ID", "PASS", "STATUS", "COST", "TIME", "CHANGES"], runs.iter().map(|r| upkeep_row(r, 60)).collect())
        });
        return Ok(Exit::OK);
    }
    let max = opt(context, "max-changes");
    if let Some(max) = &max {
        let ok = max == "default" || matches!(js::trim(max), "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "10");
        if !ok {
            return Err(usage("--max-changes is a whole number from 1 to 10, or default."));
        }
    }
    let mut passes: Option<Map> = None;
    let given = context.options.many("pass").iter().map(|item| (*item).to_owned()).collect::<Vec<_>>();
    if !given.is_empty() {
        let pattern = Regex::new(r"(?i)^([a-z0-9._-]+)=(on|off)$").map_err(|error| CliError::new(error.to_string()))?;
        let mut map = Map::new();
        for item in &given {
            let Some(found) = pattern.captures(js::trim(item)) else { return Err(usage("--pass expects <id>=on or <id>=off.")) };
            map.insert(found[1].to_owned(), json!(found[2].to_lowercase() == "on"));
        }
        passes = Some(map);
    }
    let mut patch = Map::new();
    if let Some(max) = &max {
        patch.insert("maxChanges".to_owned(), if max == "default" { Value::Null } else { json::number(js::parse_number(js::trim(max))) });
    }
    if context.flag("on") {
        patch.insert("on".to_owned(), json!(true));
    }
    if context.flag("off") {
        patch.insert("on".to_owned(), json!(false));
    }
    if let Some(feed) = opt(context, "feed") {
        patch.insert("report".to_owned(), json!(feed == "on"));
    }
    if let Some(upkeep) = opt(context, "upkeep") {
        patch.insert("upkeep".to_owned(), json!(upkeep == "on"));
    }
    if let Some(passes) = passes {
        patch.insert("passes".to_owned(), Value::Object(passes));
    }
    if let Some(name) = opt(context, "keep-skill") {
        let before = context.call("bots.learning", [json!(reference)])?;
        let skill = learned_skill(&before, &name, &reference)?;
        patch.insert("keepSkill".to_owned(), get(&skill, "name").cloned().unwrap_or(Value::Null));
    }
    if let Some(name) = opt(context, "retire-skill") {
        let before = context.call("bots.learning", [json!(reference)])?;
        let skill = learned_skill(&before, &name, &reference)?;
        if !confirm(
            context,
            &format!("Retire the skill {} for {}? It stops loading in sessions and stays restorable.", safe(get(&skill, "name")), named(get(&before, "name"))),
        )? {
            return Ok(Exit::FAILED);
        }
        patch.insert("retireSkill".to_owned(), get(&skill, "name").cloned().unwrap_or(Value::Null));
    }
    if let Some(name) = opt(context, "restore-skill") {
        let before = context.call("bots.learning", [json!(reference)])?;
        let skill = learned_skill(&before, &name, &reference)?;
        patch.insert("restoreSkill".to_owned(), get(&skill, "name").cloned().unwrap_or(Value::Null));
    }
    if let Some(name) = opt(context, "forget-skill") {
        let before = context.call("bots.learning", [json!(reference)])?;
        let skill = learned_skill(&before, &name, &reference)?;
        if !confirm(context, &format!("Remove the skill {} that {} learned? Its other skills stay.", safe(get(&skill, "name")), named(get(&before, "name"))))? {
            return Ok(Exit::FAILED);
        }
        patch.insert("forgetSkill".to_owned(), get(&skill, "name").cloned().unwrap_or(Value::Null));
    }
    if context.flag("reset") {
        let before = context.call("bots.learning", [json!(reference)])?;
        if !confirm(
            context,
            &format!(
                "Forget everything {} noted for self-improvement ({} waiting, {} being watched)? Its memory and profile stay as they are.",
                named(get(&before, "name")),
                count(jsv::length(get(&before, "pending")), "pattern"),
                count(jsv::length(get(&before, "open")), "change")
            ),
        )? {
            return Ok(Exit::FAILED);
        }
        patch.insert("reset".to_owned(), json!(true));
    }
    let view = if patch.is_empty() {
        context.call("bots.learning", [json!(reference)])?
    } else {
        context.call("bots.learning.set", [json!(reference), Value::Object(patch)])?
    };
    context.print_with(&view, learning_text);
    Ok(Exit::OK)
}

fn bots_sections_list(context: &mut Context) -> Result<i32> {
    let list = context.call("bots.sections", [])?;
    context.print_with(&list, |list| {
        let sections = items(Some(list));
        if sections.is_empty() {
            return "No sections yet. Add one with `botkins bots sections add <name>`.".to_owned();
        }
        let rows: Vec<Vec<String>> = sections
            .iter()
            .map(|entry| {
                vec![
                    named(get(entry, "name")),
                    items(get(entry, "bots")).iter().map(|bot| named(get(bot, "name"))).collect::<Vec<_>>().join(", "),
                    jsv::cell(get(entry, "id")),
                ]
            })
            .collect();
        table(&["NAME", "BOTS", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn bots_sections_add(context: &mut Context) -> Result<i32> {
    let name = one(context, "Give the section a name.")?;
    let made = context.call("bots.sections.add", [json!(name)])?;
    let text = format!(
        "Added the section {}. Put a bot in it with `botkins bots flags <bot> --section {}`.",
        named(get(&made, "name")),
        shell_word(&show(get(&made, "name")), "<the section>")
    );
    context.print(&made, text);
    Ok(Exit::OK)
}

fn bots_sections_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the section (its name or id), then its new name."));
    }
    let done = context.call("bots.sections.rename", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&done, format!("Renamed it to {}.", named(get(&done, "name"))));
    Ok(Exit::OK)
}

fn bots_sections_move(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the section (its name or id), then its place (1 is the top)."));
    }
    let list = context.call("bots.sections.move", [json!(context.args[0]), json!(context.args[1])])?;
    context.print_with(&list, |list| {
        items(Some(list)).iter().enumerate().map(|(at, entry)| format!("{}. {}", at + 1, named(get(entry, "name")))).collect::<Vec<_>>().join("\n")
    });
    Ok(Exit::OK)
}

fn bots_sections_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the section (its name or id).")?;
    let found = context.call("bots.sections.get", [json!(reference), json!({ "exact": true })])?;
    let bots = jsv::length(get(&found, "bots"));
    let tail = if bots > 0 { format!("Its {} stay, in no section.", count(bots, "bot")) } else { "It has no bots.".to_owned() };
    if !confirm(context, &format!("Remove the section {}? {tail}", named(get(&found, "name"))))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("bots.sections.remove", [get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Removed the section {}.", named(get(&gone, "name"))));
    Ok(Exit::OK)
}

fn bots_import(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        let list = context.call("bots.importable", [])?;
        context.print_with(&list, |list| {
            let agents = items(Some(list));
            if agents.is_empty() {
                return "No provider that is on has an agent to bring in. For Copilot, the agents are the files in ~/.copilot/agents.".to_owned();
            }
            let rows: Vec<Vec<String>> = agents
                .iter()
                .map(|agent| {
                    vec![
                        named(get(agent, "name")),
                        named(get(agent, "role")),
                        named(get(agent, "providerName")),
                        agent_line(agent).to_owned(),
                        safe(get(agent, "key")),
                    ]
                })
                .collect();
            format!("{}\nBring one in with `botkins bots import <agent>`.", table(&["NAME", "ROLE", "FROM", "STATE", "KEY"], &rows))
        });
        return Ok(Exit::OK);
    }
    let found = context.call("bots.import.preview", [json!(context.args)])?;
    let agents = items(Some(&found));
    if let Some(broken) = agents.iter().find(|agent| yes(get(agent, "problem"))) {
        return Err(CliError::new(format!("{} can't be added. {}", safe(get(broken, "name")), safe(get(broken, "problem")))));
    }
    let fresh: Vec<&Value> = agents.iter().filter(|agent| yes(get(agent, "willAdd"))).collect();
    let skipped: Vec<Option<&Value>> = agents.iter().filter(|agent| yes(get(agent, "added"))).map(|agent| get(agent, "name")).collect();
    let skipped_names = skipped.iter().map(|name| named(*name)).collect::<Vec<_>>().join(", ");
    if fresh.is_empty() {
        let names: Vec<Value> = skipped.iter().map(|name| name.cloned().unwrap_or(Value::Null)).collect();
        let shown_value = json!({ "added": [], "skipped": names });
        let text = format!("Nothing to add: {skipped_names}{}", if skipped.len() == 1 { " is a bot already." } else { " are bots already." });
        context.print(&shown_value, text);
        return Ok(Exit::OK);
    }
    let mut lines = vec![
        format!(
            "This makes {} from {}. Their instructions are words from elsewhere, and they steer the bot:",
            if fresh.len() == 1 { "a bot".to_owned() } else { count(fresh.len(), "bot") },
            if fresh.len() == 1 { "this agent" } else { "these agents" }
        ),
        String::new(),
    ];
    lines.extend(agent_block(&fresh));
    if !skipped.is_empty() {
        lines.push(String::new());
        lines.push(format!("Left out, because it is a bot already: {skipped_names}."));
    }
    shown(context, &lines.join("\n"));
    if !confirm(context, &format!("Make {}?", if fresh.len() == 1 { "this bot".to_owned() } else { format!("these {}", count(fresh.len(), "bot")) }))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("bots.import", [json!(context.args)])?;
    let added = items(get(&done, "added"));
    let left = items(get(&done, "skipped"));
    let text = format!(
        "{}{}",
        if added.is_empty() {
            "Nothing was added.".to_owned()
        } else {
            format!("Added {}.", added.iter().map(|bot| named(get(bot, "name"))).collect::<Vec<_>>().join(", "))
        },
        if left.is_empty() {
            String::new()
        } else {
            format!(" Left out: {} (a bot already).", left.iter().map(|name| named(Some(name))).collect::<Vec<_>>().join(", "))
        }
    );
    context.print(&done, text);
    Ok(Exit::OK)
}

/// A file of this computer written for the person alone, as `writeFileSync(path, text, { mode: 0o600 })` does.
fn write_private(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(bytes)
}

/// `path.basename(path)`.
fn basename(path: &str) -> String {
    let trimmed = path.trim_end_matches('/');
    trimmed.rsplit('/').next().unwrap_or("").to_owned()
}

fn bots_export(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    if context.flag("include-scripts") && !context.flag("include-routines") {
        return Err(usage("--include-scripts goes with --include-routines."));
    }
    let format = context.opt("format").map(str::to_owned);
    if format.as_deref().is_some_and(|format| !["bundle", "json"].contains(&format)) {
        return Err(usage("--format is bundle or json."));
    }
    if format.as_deref() == Some("json") && (context.flag("include-memory") || context.flag("include-routines") || context.flag("no-user-profile")) {
        return Err(usage("--format json is a plain template: it has no memory, routines or profile files."));
    }
    let mut request = Map::new();
    request.insert("memory".to_owned(), json!(context.flag("include-memory")));
    request.insert("routines".to_owned(), json!(context.flag("include-routines")));
    request.insert("scripts".to_owned(), json!(context.flag("include-scripts")));
    request.insert("userProfile".to_owned(), json!(!context.flag("no-user-profile")));
    if let Some(format) = &format {
        request.insert("format".to_owned(), json!(format));
    }
    let file = context.call("bots.export", [json!(reference), Value::Object(request)])?;
    for line in items(get(&file, "warnings")) {
        shown(context, &format!("Note: {}", safe(Some(line))));
    }
    let text = show(get(&file, "text"));
    let output = context.opt("output").map(str::to_owned);
    if output.as_deref() == Some("-") {
        context.stdout.write(&text);
        return Ok(Exit::OK);
    }
    let path = output.unwrap_or_else(|| format!("{}/{}", context.cwd.to_string_lossy().trim_end_matches('/'), show(get(&file, "file"))));
    if std::path::Path::new(&path).exists() && !confirm(context, &format!("Replace the file {}?", js::quoted(&crate::shared::safe(&path))))? {
        return Ok(Exit::FAILED);
    }
    write_private(&path, text.as_bytes())
        .map_err(|error| CliError::new(format!("The file {path} can't be written: {}", crate::shared::node_error(&error, "open", Some(&path)))))?;
    let mut done = Map::new();
    for (key, value) in [("name", get(&file, "name").cloned()), ("path", Some(json!(path))), ("warnings", get(&file, "warnings").cloned())] {
        if let Some(value) = value {
            done.insert(key.to_owned(), value);
        }
    }
    let text = format!(
        "Wrote {} to {}. Bring it in on another computer with `botkins bots import-file {}`.",
        named(get(&file, "name")),
        crate::shared::safe(&path),
        shell_word(&path, "<file>")
    );
    context.print(&Value::Object(done), text);
    Ok(Exit::OK)
}

/// The file of an import: its name and its text.
fn import_file(context: &mut Context, path: &str) -> Result<Value> {
    let mut file = Map::new();
    if path != "-" {
        file.insert("name".to_owned(), json!(basename(path)));
    }
    file.insert("text".to_owned(), json!(file_text(context, path, "file")?));
    Ok(Value::Object(file))
}

fn bots_import_file(context: &mut Context) -> Result<i32> {
    let path = one(context, "Name the agent file, or - for standard input.")?;
    stdin_means_yes(context, Some(&path))?;
    let file = import_file(context, &path)?;
    let name = context.opt("name").map_or(Value::Null, |name| json!(name));
    let found = context.call("bots.importFile.preview", [file.clone(), name.clone()])?;
    shown(context, &agent_file_text(&found));
    if items(get(&found, "routines")).iter().any(|routine| yes(get(routine, "script"))) {
        shown(context, "\nThe scripts above run on this computer, outside any sandbox, when you turn their routines on.");
    }
    if !confirm(context, "Make this bot?")? {
        return Ok(Exit::FAILED);
    }
    let made = context.call("bots.importFile", [file, name, json!({ "agreed": true })])?;
    let report = get(&made, "report");
    let mut lines = vec![format!(
        "Added {}.{}",
        named(get(&made, "name")),
        if jsv::filled(field(report, "routines")) {
            format!(" Its {} are paused.", count(jsv::length(field(report, "routines")), "routine"))
        } else {
            String::new()
        }
    )];
    if jsv::filled(field(report, "skipped")) {
        lines.push(format!("Left out: {}.", items(field(report, "skipped")).iter().map(|item| safe(Some(item))).collect::<Vec<_>>().join("; ")));
    }
    lines.extend(unmapped_lines(field(report, "unmapped")).into_iter().filter(|line| !line.is_empty()));
    lines.push(format!("Talk to it with `botkins chat {}`.", bot_word(get(&made, "name"))));
    context.print(&made, lines.join("\n"));
    Ok(Exit::OK)
}

fn templates_list(context: &mut Context) -> Result<i32> {
    let list = context.call("templates.list", [])?;
    context.print_with(&list, |list| {
        let entries = items(Some(list));
        if entries.is_empty() {
            return "No templates yet. Save one from a bot with `botkins templates save <bot>`.".to_owned();
        }
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![
                    named(get(entry, "name")),
                    named(get(entry, "role")),
                    if get(entry, "source") == Some(&json!("imported")) {
                        format!("imported{}", if yes(get(entry, "from")) { format!(" ({})", named(get(entry, "from"))) } else { String::new() })
                    } else {
                        "saved".to_owned()
                    },
                    jsv::cell(get(entry, "id")),
                ]
            })
            .collect();
        table(&["NAME", "ROLE", "FROM", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn templates_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the template (its name or id, or name@marketplace from `botkins templates browse`).")?;
    let found = read_template(context, &reference)?;
    let marketplace = yes(get(&found, "marketplace"));
    context.print_with(&found, |found| if marketplace { market_text(found) } else { template_text(found) });
    Ok(Exit::OK)
}

fn templates_browse(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give at most one search."));
    }
    let mut query = Map::new();
    if let Some(search) = context.args.first().filter(|search| !search.is_empty()) {
        query.insert("query".to_owned(), json!(search));
    }
    for key in ["category", "marketplace"] {
        if let Some(value) = context.opt(key).filter(|value| !value.is_empty()) {
            query.insert(key.to_owned(), json!(value));
        }
    }
    let found = context.call("templates.browse", [Value::Object(query)])?;
    context.print_with(&found, |result| {
        let agents = items(get(result, "agents"));
        if agents.is_empty() {
            return "No agent templates match.".to_owned();
        }
        let rows: Vec<Vec<String>> = agents
            .iter()
            .map(|agent| {
                vec![
                    named(get(agent, "name")),
                    named(get(agent, "role")),
                    jsv::cell(get(agent, "categoryName")),
                    named(get(agent, "marketplaceName")),
                    jsv::cell(get(agent, "id")),
                ]
            })
            .collect();
        table(&["NAME", "ROLE", "CATEGORY", "FROM", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn templates_use(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name a template from `botkins templates list` or `botkins templates browse`.")?;
    let found = read_template(context, &reference)?;
    let marketplace = yes(get(&found, "marketplace"));
    shown(
        context,
        &format!("This template's words steer the bot that is made from it:\n\n{}", if marketplace { market_text(&found) } else { template_text(&found) }),
    );
    if !confirm(context, "Make a bot from it?")? {
        return Ok(Exit::FAILED);
    }
    let made = context.call(
        "templates.use",
        [
            get(&found, "id").cloned().unwrap_or(Value::Null),
            context.opt("name").map_or(Value::Null, |name| json!(name)),
            json!({ "version": 2, "saved": !marketplace, "template": found }),
        ],
    )?;
    let text = format!(
        "Added {} ({}). Talk to it with `botkins chat {}`.",
        named(get(&made, "name")),
        named(get(&made, "role")),
        shell_word(&show(get(&made, "name")), "<the bot>")
    );
    context.print(&made, text);
    Ok(Exit::OK)
}

fn templates_save(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the bot (its name or id).")?;
    let template = context.call("templates.save", [json!(reference), context.opt("name").map_or(Value::Null, |name| json!(name))])?;
    let text = format!(
        "Saved the template {}. Share it with `botkins templates export {} --file <path>`.",
        named(get(&template, "name")),
        shell_word(&show(get(&template, "name")), "<the template>")
    );
    context.print(&template, text);
    Ok(Exit::OK)
}

fn templates_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the template (its name or id), then its new name."));
    }
    let template = context.call("templates.rename", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&template, format!("Renamed it to {}.", named(get(&template, "name"))));
    Ok(Exit::OK)
}

fn templates_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the template (its name or id).")?;
    let found = context.call("templates.get", [json!(reference), json!({ "exact": true })])?;
    if !confirm(context, &format!("Remove the template {}?", named(get(&found, "name"))))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("templates.remove", [get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Removed the template {}.", named(get(&gone, "name"))));
    Ok(Exit::OK)
}

fn templates_export(context: &mut Context) -> Result<i32> {
    let bot = context.opt("bot").map(str::to_owned);
    if context.args.len() > 1 || (context.args.len() == 1) == bot.is_some() {
        return Err(usage("Name one template, or give --bot <bot>, one of them."));
    }
    let target = context.opt("file").filter(|file| *file != "-").map(str::to_owned);
    // The question comes first: a refused replace makes no export.
    if let Some(path) = &target
        && std::path::Path::new(path).exists()
        && !confirm(context, &format!("Replace the file {}?", js::quoted(&crate::shared::safe(path))))?
    {
        return Ok(Exit::FAILED);
    }
    let request = match context.args.first() {
        Some(template) => json!({ "template": template }),
        None => json!({ "bot": bot }),
    };
    let file = context.call("templates.export", [request])?;
    let Some(path) = target else {
        context.print_with(&file, |made| safe_lines(show(get(made, "text")).trim_end_matches('\n')));
        return Ok(Exit::OK);
    };
    std::fs::write(&path, show(get(&file, "text")))
        .map_err(|error| CliError::new(format!("The file {path} can't be written: {}", crate::shared::node_error(&error, "open", Some(&path)))))?;
    let mut done = Map::new();
    if let Some(name) = get(&file, "name") {
        done.insert("name".to_owned(), name.clone());
    }
    done.insert("path".to_owned(), json!(path));
    context.print(&Value::Object(done), format!("Wrote {}.", crate::shared::safe(&path)));
    Ok(Exit::OK)
}

fn templates_import(context: &mut Context) -> Result<i32> {
    let path = one(context, "Name the template file, or - for standard input.")?;
    stdin_means_yes(context, Some(&path))?;
    let file = import_file(context, &path)?;
    let found = context.call("templates.import.preview", [file.clone()])?;
    let mut lines = vec![
        "This file holds a template. Its words steer a bot that is made from it:".to_owned(),
        String::new(),
        format!("  {}", named(get(&found, "name"))),
        format!("      Role: {}", named(get(&found, "role"))),
    ];
    if yes(get(&found, "summary")) {
        lines.push(format!("      About: {}", named(get(&found, "summary"))));
    }
    lines.push(format!("      Instructions ({}):", count(jsv::length(get(&found, "instructions")), "character")));
    lines.push(indent_value(get(&found, "instructions"), "        "));
    lines.extend(bundle_lines(get(&found, "bundle")));
    if yes(get(&found, "exists")) {
        lines.push(String::new());
        lines.push("A template with this name is saved already. This one is saved beside it.".to_owned());
    }
    shown(context, &lines.join("\n"));
    if !confirm(context, "Save this template?")? {
        return Ok(Exit::FAILED);
    }
    let template = context.call("templates.import", [file])?;
    context.print(&template, format!("Saved the template {}.", named(get(&template, "name"))));
    Ok(Exit::OK)
}
