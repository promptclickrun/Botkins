//! The commands of `desktop/cli/commands/spaces.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    datefmt,
    input::{confirm, read_all},
    jsv::{self, field, get, items, length, number, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::{read_text, safe as safe_text, shell_word},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/spaces.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("spaces", Node::group("Spaces: pages of panels and cards. List them, make one, change one, ask a bot about one", vec![
                ("list", Node::leaf("List the spaces on this computer", "botkins spaces list", spaces_list)),
                ("show", Node::leaf("Show one space with its panels and its cards", "botkins spaces show <space>", spaces_show)),
                ("add", Node::leaf("Make a new space (private to you until it is shared)", "botkins spaces add <name>…", spaces_add)
                    .details("The name is up to 40 characters. A new space is private. (A space is shared from the phone and the window.)")),
                ("rename", Node::leaf("Give a space another name", "botkins spaces rename <space> <name>", spaces_rename)
                    .details("Today, Feed, Ideas and Goals cannot be renamed.")
                    .arguments(json!([{"name":"space","required":true},{"name":"name","required":true}]))),
                ("remove", Node::leaf("Delete a space with its panels, their routines, their views and its cards", "botkins spaces remove <space> [--yes]", spaces_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This deletes the space, every panel in it with its routine, its views and its notes, every card in it, and the chat of updates of each panel. It cannot be undone. A chat that was started from the space stays, with no space. The command shows what goes and asks; with no terminal it needs --yes. Today, Feed, Ideas and Goals cannot be deleted.")),
                ("project", Node::leaf("Attach a space to a project, or take it off", "botkins spaces project <space> [<project>] [--none]", spaces_project)
                    .options(vec![Opt::flag("none", "Take the space off its project")])
                    .details("Only your own spaces go with a project. A space with a project gives its bots that project's folder to work in, as the app's own rule says.")),
                ("ask", Node::leaf("Ask a bot about a space, or about one of its panels (a turn of the bot's model)", "botkins spaces ask <space> --bot <bot> [--panel <panel>] [<message>…] [--file <path>]", spaces_ask)
                    .options(vec![Opt::text("bot", "bot", "The bot to ask (name or id)"), Opt::text("panel", "panel", "Ask about this panel of the space (its title or id)"), Opt::text("file", "path", "Read the message from a file (\"-\" reads standard input)")])
                    .details("This opens a chat with the bot that is about the space, and sends the message. That starts a turn of the bot's model, which can cost money. The command does not wait: it prints the chat's id, and the answer comes in that chat (`botkins chats show <chat>`). The message is a long text: give it as words, or with --file.")
                    .arguments(json!([{"name":"space","required":true},{"name":"message","required":false,"many":true}]))),
            ])
                .details("A space is a named page of panels and cards on this computer. Every person has four: Today, Feed, Ideas and Goals; they cannot be renamed or deleted. A bot publishes panels (`botkins panels`) and posts cards (`botkins cards`). From a terminal you are the owner, so you see every space on this computer, also one that a team member made. A space is named by its name or its id; a name is looked for among your own spaces first.")),
        ("panels", Node::group("Panels: what a bot publishes in a space. Show, hide, order, move, refresh, schedule and ask", vec![
                ("list", Node::leaf("List the panels, with their space, size and refresh", "botkins panels list [--space <space>] [--bot <bot>]", panels_list)
                    .options(vec![Opt::text("space", "space", "Only the panels of this space"), Opt::text("bot", "bot", "Only the panels of this bot")])),
                ("show", Node::leaf("Show one panel whole: its content, its routine, its saved state and its notes", "botkins panels show <panel> [--space <space>]", panels_show)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])
                    .details("The content is the bot's text, shown safely: a custom view is not drawn in a terminal. `--json` has everything as the bot published it.")),
                ("hide", Node::leaf("Hide a panel from the space's page. The panel and its routine stay", "botkins panels hide <panel> [--space <space>]", panels_hide)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])),
                ("unhide", Node::leaf("Show a hidden panel on the space's page again", "botkins panels unhide <panel> [--space <space>]", panels_unhide)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])),
                ("size", Node::leaf("Set a panel's size: small, wide or tall", "botkins panels size <panel> <size> [--space <space>]", panels_size)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])
                    .arguments(json!([{"name":"panel","required":true},{"name":"size","required":true}]))),
                ("order", Node::leaf("Move a panel one place earlier or later among the panels of its space", "botkins panels order <panel> <direction> [--space <space>]", panels_order)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])
                    .details("The direction is earlier or later. To put a panel before a certain panel, or in another space, use `botkins panels move`.")
                    .arguments(json!([{"name":"panel","required":true},{"name":"direction","required":true}]))),
                ("move", Node::leaf("Put a panel in a space, at its end or before another panel", "botkins panels move <panel> <space> [--before <panel> | --standalone] [--space <space>]", panels_move)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("standalone", "Name the current page to separate an app. Keeps team access, leaves old page links."), Opt::text("before", "panel", "Put it before this panel of the target space (its title or id). Without it: at the end")])
                    .details("A bot has one panel for each key in a space, and a space holds up to 40 panels. The same space puts the panel in order there. (--space here names where the panel is now.)")
                    .arguments(json!([{"name":"panel","required":true},{"name":"space","required":true}]))),
                ("project", Node::leaf("Attach a panel to a project, or take it off", "botkins panels project <panel> [<project>] [--none] [--space <space>]", panels_project)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("none", "Take the panel off its project")])
                    .details("The panel's bot then works in that project when it refreshes the panel.")),
                ("refresh", Node::leaf("Have a panel's bot refresh it now (a turn of the bot's model)", "botkins panels refresh <panel> [--space <space>]", panels_refresh)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])
                    .details("This starts a turn of the bot's model, in the panel's own chat of updates, and can cost money. The command does not wait for the turn: the panel changes when the bot publishes. A panel that is refreshing already is left as it is.")),
                ("new", Node::leaf("Ask a bot to make a new panel from a sentence (a turn of the bot's model)", "botkins panels new --space <space> --bot <bot> [--standalone] [--start <kind>] [--refresh <when>] [--at <HH:MM>] [--days <list>] [--timezone <zone>] [--project <project>] [<sentence>…] [--file <path>] [--yes]", panels_new)
                    .options(vec![Opt::text("space", "space", "The space the panel goes in (its name or id)"), Opt::text("bot", "bot", "The bot that makes and refreshes the panel (name or id)"), Opt::text("start", "kind", "How it starts: checklist, tracker, chart, table, notes or app"), Opt::flag("standalone", "Create a private Space for this app on the same computer"), Opt::text("refresh", "when", "Refresh it on a schedule: daily, weekdays, weekly, or a cron line of five fields in quotes"), Opt::text("at", "HH:MM", "The time of day, as 24-hour time such as 09:00"), Opt::text("days", "list", "For weekly: the days, such as mon,wed,fri"), Opt::text("timezone", "zone", "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins"), Opt::text("project", "project", "Attach the panel to this project (name or id)"), Opt::text("file", "path", "Read the sentence from a file (\"-\" reads standard input)"), Opt::flag("yes", "Do not ask first")])
                    .details("This opens a chat with the bot and sends your sentence, which starts a turn of the bot's model and can cost money. The command does not wait: it prints the chat's id, and the panel appears in the space when the bot publishes it (`botkins chats show <chat>`). --start gives the bot one more line: checklist, tracker, chart, table, notes or app. With --refresh the panel also gets a routine that runs your sentence on that schedule, with nobody watching, once the bot has published the panel. The command then shows the routine as it will be (the bot, the schedule in words, the next two times, your sentence) and asks; with no terminal it needs --yes. The schedule is a kind with its fields: daily or weekdays (--at), weekly (--at and --days), or a cron line of five fields (minute, hour, day of the month, month, day of the week). A panel's routine repeats. Every time is in --timezone, else the zone of the computer that runs Botkins; the command prints the zone. A schedule that runs more often than every 15 minutes shows its cost and needs the yes too: each run uses one model turn.")
                    .arguments(json!([{"name":"sentence","required":false,"many":true}]))),
                ("ask", Node::leaf("Ask a bot about a panel (a turn of the bot's model)", "botkins panels ask <panel> --bot <bot> [<message>…] [--file <path>] [--space <space>]", panels_ask)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::text("bot", "bot", "The bot to ask (name or id)"), Opt::text("file", "path", "Read the message from a file (\"-\" reads standard input)")])
                    .details("This opens a chat with the bot that is about the panel, and sends the message. That starts a turn of the bot's model, which can cost money. The command does not wait: it prints the chat's id (`botkins chats show <chat>`). It is the same as `botkins spaces ask <space> --panel <panel>`.")
                    .arguments(json!([{"name":"panel","required":true},{"name":"message","required":false,"many":true}]))),
                ("remove", Node::leaf("Delete a panel with its routine, its views, its saved state and its notes", "botkins panels remove <panel> [--space <space>] [--yes]", panels_remove)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("yes", "Do not ask first")])
                    .details("This cannot be undone. The command shows what goes and asks; with no terminal it needs --yes. The panel's bot can publish a new one with the same key later. To keep a panel and only take it off the page, use `botkins panels hide`.")),
                ("routine", Node::group("A panel's routine: its bot refreshes the panel on a schedule", vec![
                    ("set", Node::leaf("Set a panel's routine: when its bot refreshes it, and what the bot does", "botkins panels routine set <panel> [--cadence <kind>] [--at <HH:MM>] [--days <list>] [--cron <five fields>] [--timezone <zone>] [--prompt <text>] [--file <path>] [--space <space>] [--yes]", routine_set)
                        .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::text("cadence", "kind", "How often: daily, weekdays or weekly"), Opt::text("at", "HH:MM", "The time of day, as 24-hour time such as 09:00"), Opt::text("days", "list", "For weekly: the days, such as mon,wed,fri"), Opt::text("timezone", "zone", "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins"), Opt::text("cron", "five fields", "A cron line: minute, hour, day of the month, month, day of the week"), Opt::text("prompt", "text", "What the bot does at each refresh (up to 4,000 characters)"), Opt::text("file", "path", "Read the prompt from a file (\"-\" reads standard input)"), Opt::flag("yes", "Do not ask first")])
                        .details("This sets the routine, or replaces the one the panel has. The command shows the whole routine first (the bot, the schedule in words, the next two times and the prompt) and asks; with no terminal it needs --yes. What is shown goes to standard error, with --yes and --json too. The schedule is a kind with its fields: daily or weekdays (--at), weekly (--at and --days), or a cron line of five fields (minute, hour, day of the month, month, day of the week). A panel's routine repeats. Every time is in --timezone, else the zone of the computer that runs Botkins; the command prints the zone. A schedule that runs more often than every 15 minutes shows its cost and needs the yes too: each run uses one model turn.")),
                    ("pause", Node::leaf("Pause a panel's routine. The routine and its prompt are kept", "botkins panels routine pause <panel> [--space <space>]", routine_pause)
                        .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])),
                    ("resume", Node::leaf("Turn a paused routine on again", "botkins panels routine resume <panel> [--space <space>] [--yes]", routine_resume)
                        .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("yes", "Do not ask first")])
                        .details("A routine that runs more often than every 15 minutes shows its cost and asks first; with no terminal it needs --yes. Any other routine is turned on with no question.")),
                    ("remove", Node::leaf("Take a panel's routine away, with its prompt", "botkins panels routine remove <panel> [--space <space>] [--yes]", routine_remove)
                        .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("yes", "Do not ask first")])
                        .details("The panel stays and its bot can still refresh it when asked (`botkins panels refresh`). The routine's prompt is gone: to keep the routine and stop it, use `botkins panels routine pause`. The command shows the routine and asks; with no terminal it needs --yes.")),
                ])
                    .details("A routine runs the panel's bot on a schedule, with nobody watching: each run is a turn of the bot's model, which can cost money. `set` shows the routine as it will be and asks first.")),
                ("set-state", Node::leaf("Set a value in an app panel's saved state, as your own change", "botkins panels set-state <panel> [<key>] [<value>] [--remove] [--file <path>] [--label <text>] [--space <space>]", panels_set_state)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("remove", "Take the key away (give no value)"), Opt::text("file", "path", "Set the keys of a JSON object from a file (\"-\" reads standard input)"), Opt::text("label", "text", "A few words for the panel's last line, such as \"ticked an item\"")])
                    .details("An app panel keeps a state that people change in it: a checklist's ticks, a tracker's counts. This changes keys of it, as you, the owner. The value is JSON when it is JSON (5, true, [1,2], {\"a\":1}) and text when it is not; a null value takes the key away, as --remove does. Several keys at once: --file with a JSON object. The host allows ten changes at once, then one a second.")
                    .arguments(json!([{"name":"panel","required":true},{"name":"key","required":false},{"name":"value","required":false}]))),
                ("note", Node::leaf("Write a note on a panel, as you", "botkins panels note <panel> [<text>…] [--file <path>] [--space <space>]", panels_note)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::text("file", "path", "Read the note from a file (\"-\" reads standard input)")])
                    .details("A note is up to 2,000 characters, and a panel holds 50. Everyone who can open the space sees it. A note is the people's, not an instruction to the bot. The host allows five notes at once, then one every five seconds.")
                    .arguments(json!([{"name":"panel","required":true},{"name":"text","required":false,"many":true}]))),
                ("remove-note", Node::leaf("Remove a note from a panel", "botkins panels remove-note <panel> <note> [--space <space>] [--yes]", panels_remove_note)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("yes", "Do not ask first")])
                    .details("The note is its id, its number in `botkins panels show` (1 is the first), or the start of its id. The owner can remove any note. A removed note cannot be got back, so the command shows it and asks; with no terminal it needs --yes.")
                    .arguments(json!([{"name":"panel","required":true},{"name":"note","required":true}]))),
                ("db-query", Node::leaf("Run a read-only SQLite query against a SQLite-enabled app panel", "botkins panels db-query <panel> <sql> [--params <json>] [--space <space>]", panels_db_query)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::text("params", "json", "Optional JSON array or object of bound SQL parameters")])
                    .arguments(json!([{"name":"panel","required":true},{"name":"sql","required":true}]))),
                ("db-exec", Node::leaf("Run an allowlisted SQLite DML/DDL statement against a SQLite-enabled app panel", "botkins panels db-exec <panel> <sql> [--params <json>] [--space <space>]", panels_db_exec)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::text("params", "json", "Optional JSON array or object of bound SQL parameters")])
                    .arguments(json!([{"name":"panel","required":true},{"name":"sql","required":true}]))),
                ("versions", Node::leaf("List saved build versions for a panel", "botkins panels versions <panel> [--space <space>]", panels_versions)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])),
                ("rollback", Node::leaf("Roll back a panel to a saved version (restoring HTML and paired DB snapshot)", "botkins panels rollback <panel> <version> [--space <space>] [--yes]", panels_rollback)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title"), Opt::flag("yes", "Do not ask first")])
                    .arguments(json!([{"name":"panel","required":true},{"name":"version","required":true}]))),
                ("snapshot", Node::leaf("Export a self-contained static HTML snapshot of a panel (no live DB or bridge)", "botkins panels snapshot <panel> [--space <space>]", panels_snapshot)
                    .options(vec![Opt::text("space", "space", "Look for the panel in this space (its name or id). Use it when two panels have one title")])),
            ])
                .details("A panel is a page that a bot publishes in a space and refreshes: text, numbers, lists, tables, bars, or a custom view. An app panel also keeps a saved state and notes that people write. A panel is named by its title or its id (`botkins panels list`); `--space` narrows a title that two spaces share. A panel's routine runs its bot on a schedule (`botkins panels routine`).")),
        ("cards", Node::group("Cards of Feed, Ideas and Goals: list them and answer them", vec![
                ("list", Node::leaf("List cards, newest first", "botkins cards list [--space <space>] [--kind <kind>] [--status <status>] [--bot <bot>]", cards_list)
                    .options(vec![Opt::text("space", "space", "Only the cards of this space (a Feed, Ideas or Goals)"), Opt::text("kind", "kind", "feed, idea or goal"), Opt::text("status", "status", "open (the default), done, cleared, retired, or all"), Opt::text("bot", "bot", "Only the cards of this bot")])),
                ("show", Node::leaf("Show one card", "botkins cards show <card>", cards_show)),
                ("act", Node::leaf("Answer a card: read, done, yes, goal, a thumb, and so on", "botkins cards act <card> <action> [<value>] [--yes]", cards_act)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("The actions: read and unread; clear (put it away); done; reopen (an open card again); yes (an idea: Let's do it, which marks it done and tells the bot); goal (an idea becomes a goal in the Goals of the person whose idea it was; the value is the category: health, relationships, finance, career, interests, productivity or other); notToday (a goal: put it away until midnight); up (a thumb up, again to take it back); down (a thumb down; the value is a reason: Not relevant, Too frequent, Already knew or Wrong timing; a Feed card is cleared); delete. A delete cannot be undone: it asks first, and with no terminal it needs --yes. The bot reads these answers to learn what helps.")
                    .arguments(json!([{"name":"card","required":true},{"name":"action","required":true},{"name":"value","required":false}]))),
                ("brief", Node::leaf("Show your Feed Brief", "botkins cards brief", cards_brief)),
                ("set-brief", Node::leaf("Update your Feed Brief to steer future Feed posts", "botkins cards set-brief <text> | --clear", cards_set_brief)
                    .options(vec![Opt::flag("clear", "Clear your Feed Brief")])
                    .arguments(json!([{"name":"text","required":false}]))),
            ])
                .details("A bot posts cards to your Feed (something to read), Ideas (a suggestion you can say yes to) and Goals (something to track). A card is named by its title or its id (`botkins cards list`). `botkins cards act` does what the buttons on a card do.")),
        ("goals", Node::group("Goal workspaces: create goals/subgoals, log progress, read letters, and review leads", vec![
                ("add", Node::leaf("Create a top-level goal or a subgoal under an existing top-level goal", "botkins goals add <title> [--body <text>] [--category <cat>] [--parent <goal>] [--bot <bot>]", goals_add)
                    .options(vec![Opt::text("body", "text", "Optional goal details"), Opt::text("category", "cat", "health, relationships, finance, career, interests, productivity or other"), Opt::text("parent", "goal", "Parent top-level goal (title or id) to create a subgoal"), Opt::text("bot", "bot", "Bot that owns the goal (name or id)")])
                    .arguments(json!([{"name":"title","required":true,"many":true}]))),
                ("show", Node::leaf("Show a goal workspace: subgoals, study state, progress, letters, notes, and files", "botkins goals show <goal> [--limit <n>]", goals_show)
                    .options(vec![Opt::text("limit", "n", "Number of recent progress entries to include (default 20)")])),
                ("progress", Node::leaf("Add a progress entry to a goal", "botkins goals progress <goal> <text> [--tags <a,b>]", goals_progress)
                    .options(vec![Opt::text("tags", "a,b", "Comma-separated short tags")])
                    .arguments(json!([{"name":"goal","required":true},{"name":"text","required":true,"many":true}]))),
                ("doc", Node::leaf("Save a goal's GOAL.md document", "botkins goals doc <goal> [<text>…] [--file <path>]", goals_doc)
                    .options(vec![Opt::text("file", "path", "Read GOAL.md from a file (\"-\" reads standard input)")])
                    .arguments(json!([{"name":"goal","required":true},{"name":"text","required":false,"many":true}]))),
                ("note", Node::leaf("Save a note file under a goal's notes/ folder", "botkins goals note <goal> <filename> [<text>…] [--file <path>]", goals_note)
                    .options(vec![Opt::text("file", "path", "Read note content from a file (\"-\" reads standard input)")])
                    .arguments(json!([{"name":"goal","required":true},{"name":"filename","required":true},{"name":"text","required":false,"many":true}]))),
                ("letter-read", Node::leaf("Mark a Goal Briefing Letter read or unread", "botkins goals letter-read <goal> <YYYY-MM-DD> [--unread]", goals_letter_read)
                    .options(vec![Opt::flag("unread", "Mark the letter unread instead of read")])
                    .arguments(json!([{"name":"goal","required":true},{"name":"date","required":true}]))),
                ("leads", Node::leaf("List owner-only inferred goal leads for a bot", "botkins goals leads <bot> [--all]", goals_leads)
                    .options(vec![Opt::flag("all", "Include converted and dismissed leads")])),
                ("lead-respond", Node::leaf("Convert or dismiss an inferred goal lead", "botkins goals lead-respond <bot> <leadId> <convert|dismiss> [--category <cat>]", goals_lead_respond)
                    .options(vec![Opt::text("category", "cat", "Optional goal category when converting")])
                    .arguments(json!([{"name":"bot","required":true},{"name":"leadId","required":true},{"name":"decision","required":true}]))),
            ])
                .details("Manage top-level goals and one-level subgoals, inspect goal workspaces (GOAL.md, study state, progress logs, Goal Briefing Letters, notes and files), mark letters read, and act on owner-only inferred goal leads.")),
    ]
}

const PANEL: &str = "Name the panel (its title or id: `botkins panels list`).";

/// `safe(value.key)`.
fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn text(value: &Value, key: &str) -> String {
    show(get(value, key))
}

fn value_of(value: &Value, key: &str) -> Value {
    get(value, key).cloned().unwrap_or(Value::Null)
}

fn ago(value: Option<&Value>) -> String {
    ago_now(&value.cloned().unwrap_or(Value::Null))
}

/// Text of more than one line as a person can be shown it: the line ends and the tabs stay, every other control
/// character is written as its number.
fn safe_lines(value: Option<&Value>) -> Vec<String> {
    show(value)
        .split('\n')
        .map(|line| line.strip_suffix('\r').unwrap_or(line))
        .map(|line| line.split('\t').map(safe_text).collect::<Vec<_>>().join("\t"))
        .collect()
}

fn word(value: Option<&Value>, placeholder: &str) -> String {
    shell_word(&show(value), placeholder)
}

/// "1 panel", "2 panels".
fn count(value: Option<&Value>, one: &str) -> String {
    let single = value.and_then(Value::as_f64) == Some(1.0);
    format!("{} {one}{}", show(value), if single { "" } else { "s" })
}

fn counted(count: usize, one: &str) -> String {
    format!("{count} {one}{}", if count == 1 { "" } else { "s" })
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// A file's text, or standard input for "-".
fn text_from(context: &mut Context, path: &str, what: &str) -> Result<String> {
    if path == "-" {
        return read_all(context);
    }
    read_text(path).map_err(|why| CliError::new(format!("The {what} {path} cannot be read: {why}")))
}

fn tidy(text: &str) -> String {
    js::trim_end(&text.replace("\r\n", "\n")).to_owned()
}

/// The words after the leading arguments, as one text; or the text of --file ("-" is standard input). Both is a mistake.
fn words_or_file(context: &mut Context, skip: usize, what: &str) -> Result<String> {
    let words = js::trim(&context.args.iter().skip(skip).cloned().collect::<Vec<_>>().join(" ")).to_owned();
    let file = context.opt("file").map(str::to_owned);
    if !words.is_empty() && file.is_some() {
        return Err(usage(format!("Give the {what} as words, or with --file, not both.")));
    }
    let body = match file {
        Some(file) => tidy(&text_from(context, &file, &format!("{what} file"))?),
        None => words,
    };
    if js::trim(&body).is_empty() {
        return Err(usage(format!("Give the {what} as words, or with --file <path> (\"-\" reads standard input).")));
    }
    Ok(body)
}

/// A time, written in the zone that it is in: "Sat, Nov 22, 2026, 9:00 AM UTC".
fn at(time: Option<&Value>, zone: Option<&Value>) -> String {
    datefmt::at(time, zone)
}

/// One line of at most `length` units.
fn clip(value: &str, length: usize) -> String {
    js::ellipsis(&js::one_line(value), length)
}

/// At most `limit` lines of a text, indented, each made safe, with a note when there is more.
fn lines(value: Option<&Value>, indent: &str, limit: usize) -> Vec<String> {
    let all = safe_lines(value);
    let mut shown: Vec<String> = all.iter().take(limit).map(|line| format!("{indent}{line}")).collect();
    if all.len() > limit {
        shown.push(format!("{indent}… ({} more lines; --json has all of it)", all.len() - limit));
    }
    shown
}

// ── How a space, a panel, a card and a routine are shown ──

fn project_name(value: &Value) -> Option<String> {
    get(value, "project").filter(|project| yes(Some(project))).map(|project| said(project, "name"))
}

fn space_row(space: &Value) -> Vec<String> {
    vec![
        said(space, "name"),
        if yes(get(space, "mine")) { "owner".to_owned() } else { said(space, "maker") },
        jsv::cell(get(space, "panels")),
        jsv::cell(field(get(space, "cards"), "open")),
        project_name(space).unwrap_or_default(),
        jsv::cell(get(space, "id")),
    ]
}

fn panel_state(panel: &Value) -> String {
    format!("{}{}", if yes(get(panel, "hidden")) { "hidden" } else { "shown" }, if yes(get(panel, "refreshing")) { ", refreshing" } else { "" })
}

fn refresh_when(panel: &Value) -> String {
    let Some(routine) = get(panel, "routine").filter(|routine| yes(Some(routine))) else { return String::new() };
    let when = if yes(get(routine, "enabled")) { jsv::cell(get(routine, "meaning")) } else { "paused".to_owned() };
    format!("{when}{}", if yes(get(routine, "fastMinutes")) { " (fast)" } else { "" })
}

fn or_text(value: &Value, key: &str, fallback: &str) -> String {
    safe_text(&jsv::show_or(get(value, key), fallback))
}

fn panel_table(list: &[Value]) -> String {
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|panel| {
            vec![
                said(panel, "title"),
                or_text(panel, "bot", ""),
                jsv::safe(field(get(panel, "space"), "name")),
                jsv::cell(get(panel, "size")),
                panel_state(panel),
                safe_text(&refresh_when(panel)),
                jsv::cell(get(panel, "id")),
            ]
        })
        .collect();
    table(&["TITLE", "BOT", "SPACE", "SIZE", "STATE", "REFRESH", "ID"], &rows)
}

fn card_table(list: &[Value], with_space: bool) -> String {
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|card| {
            let mut row = vec![
                jsv::cell(get(card, "kind")),
                format!("{}{}", text(card, "status"), if yes(get(card, "notToday")) { " (not today)" } else { "" }),
                said(card, "title"),
                or_text(card, "bot", ""),
            ];
            if with_space {
                row.push(jsv::safe(field(get(card, "space"), "name")));
            }
            row.push(jsv::cell(get(card, "id")));
            row
        })
        .collect();
    let mut headers = vec!["KIND", "STATUS", "TITLE", "BOT"];
    if with_space {
        headers.push("SPACE");
    }
    headers.push("ID");
    table(&headers, &rows)
}

fn space_text(space: &Value) -> String {
    let builtin =
        if yes(get(space, "builtin")) { format!("One of the four spaces that every person has ({}). ", text(space, "builtin")) } else { String::new() };
    let maker = if yes(get(space, "mine")) { "the owner".to_owned() } else { said(space, "maker") };
    let mut all = vec![format!("{}   {}", said(space, "name"), text(space, "id")), format!("{builtin}Made by: {maker}.")];
    if let Some(project) = project_name(space) {
        all.push(format!("Project: {project}"));
    }
    all.push(format!(
        "Panels: {}. Routines: {}. Views: {}. Cards: {} open of {}.",
        text(space, "panels"),
        text(space, "routines"),
        text(space, "views"),
        show(field(get(space, "cards"), "open")),
        show(field(get(space, "cards"), "total"))
    ));
    all.push(String::new());
    let panels = items(get(space, "panelList"));
    if panels.is_empty() {
        all.push(format!(
            "No panels yet. Ask a bot for one with `botkins panels new --space {} --bot <bot> \"<what the panel is for>\"`.",
            word(get(space, "name"), "<the space>")
        ));
    } else {
        all.push("Panels:".to_owned());
        all.push(panel_table(panels));
    }
    let cards = items(get(space, "cardList"));
    if !cards.is_empty() {
        all.extend([String::new(), "Cards:".to_owned(), card_table(cards, false)]);
    }
    all.join("\n")
}

fn cost_sentence(minutes: Option<&Value>) -> String {
    let every = if minutes.and_then(Value::as_f64) == Some(1.0) { "minute".to_owned() } else { format!("{} minutes", show(minutes)) };
    format!("this runs as often as every {every}. Each run uses one model turn, and a model turn can cost money.")
}

fn paused(routine: &Value) -> &'static str {
    if yes(get(routine, "enabled")) { "" } else { " (paused)" }
}

fn routine_lines(routine: &Value) -> Vec<String> {
    let mut all = vec![format!("Routine: {}{}", said(routine, "meaning"), paused(routine)), format!("Time zone: {}", said(routine, "timezone"))];
    if yes(get(routine, "enabled")) && yes(get(routine, "nextAt")) {
        all.push(format!("Next refresh: {}", at(get(routine, "nextAt"), get(routine, "timezone"))));
    }
    if yes(get(routine, "fastMinutes")) {
        all.push(format!("Cost: {}", cost_sentence(get(routine, "fastMinutes"))));
    }
    if yes(get(routine, "setBy")) {
        all.push(format!("Set by: {}", said(routine, "setBy")));
    }
    if yes(get(routine, "prompt")) {
        all.push("Routine's prompt:".to_owned());
        all.extend(lines(get(routine, "prompt"), "    ", 12));
    }
    all
}

/// `[entry.label, entry.value]` as a person reads them.
fn item(entry: &Value) -> String {
    match entry {
        Value::String(text) => text.clone(),
        Value::Object(_) | Value::Array(_) => {
            let parts: Vec<Value> = ["label", "value"].iter().filter_map(|key| get(entry, key).cloned()).collect();
            jsv::join(&parts, ": ")
        }
        other => js::string(other),
    }
}

fn item_lines(block: &Value) -> Vec<String> {
    items(get(block, "items")).iter().take(40).map(|entry| format!("  - {}", safe_text(&clip(&item(entry), 200)))).collect()
}

fn note_of(block: &Value) -> String {
    if yes(get(block, "note")) { format!(" ({})", said(block, "note")) } else { String::new() }
}

/// One block of a panel as plain text: what a person sees in the panel.
fn block_lines(block: &Value) -> Vec<String> {
    match get(block, "type").and_then(Value::as_str) {
        Some("markdown") => lines(get(block, "text"), "  ", 12),
        Some("metric") => vec![format!("  {}: {}{}", said(block, "label"), said(block, "value"), note_of(block))],
        Some("progress") => vec![format!("  {}: {} of {}{}", said(block, "label"), said(block, "value"), said(block, "max"), note_of(block))],
        Some("list" | "badges") => item_lines(block),
        Some("bars") => {
            let mut all = vec![format!("  {}", said(block, "label"))];
            all.extend(item_lines(block));
            all
        }
        Some("table") => {
            let mut rows = vec![get(block, "columns")];
            if let Some(Value::Array(held)) = get(block, "rows") {
                rows.extend(held.iter().take(40).map(Some));
            }
            rows.into_iter()
                .map(|row| match row {
                    Some(Value::Array(cells)) => {
                        format!("  {}", cells.iter().map(|cell| safe_text(&clip(&js::string(cell), 60))).collect::<Vec<_>>().join(" | "))
                    }
                    other => format!("  {}", jsv::safe(other)),
                })
                .collect()
        }
        Some("html") => vec!["  A custom view (a page of its own). --json has its place; the window and the phone draw it.".to_owned()],
        _ => vec![format!("  {}", safe_text(&clip(&js::stringify(block), 200)))],
    }
}

fn panel_text(panel: &Value) -> String {
    let project = project_name(panel).map_or_else(String::new, |name| format!(" Project: {name}."));
    let updated = if yes(get(panel, "updatedAt")) { format!(", updated {}", ago(get(panel, "updatedAt"))) } else { String::new() };
    let refreshing = if yes(get(panel, "refreshing")) { " It is refreshing now." } else { "" };
    let made = if yes(get(panel, "createdBy")) { format!(" Made for {}.", said(panel, "createdBy")) } else { String::new() };
    let mut all = vec![
        format!("{}   {}", said(panel, "title"), text(panel, "id")),
        format!(
            "Space: {}. Bot: {}. Size: {}. {}{project}",
            jsv::safe(field(get(panel, "space"), "name")),
            or_text(panel, "bot", "none"),
            text(panel, "size"),
            if yes(get(panel, "hidden")) { "Hidden." } else { "Shown." }
        ),
        format!("Revision {}{updated}.{refreshing}{made}", text(panel, "revision")),
    ];
    match get(panel, "routine").filter(|routine| yes(Some(routine))) {
        Some(routine) => all.extend(routine_lines(routine)),
        None => all.push("No routine: the bot refreshes it only when it is asked.".to_owned()),
    }
    let blocks = items(get(panel, "blocks"));
    all.push(String::new());
    all.push(format!("Content ({}):", counted(blocks.len(), "block")));
    if blocks.is_empty() {
        all.push("  (empty)".to_owned());
    }
    for block in blocks {
        all.push(if yes(get(block, "type")) { format!("[{}]", text(block, "type")) } else { "[block]".to_owned() });
        all.extend(block_lines(block));
    }
    if let Some(state) = get(panel, "state").filter(|state| yes(Some(state))) {
        all.push(String::new());
        all.push(format!("Saved state of an app panel (revision {}):", text(panel, "stateRev")));
        all.extend(lines(Some(&Value::String(js::stringify_indented(state, 2))), "  ", 30));
    }
    let notes = items(get(panel, "notes"));
    if !notes.is_empty() {
        all.push(String::new());
        all.push(format!("Notes ({}):", notes.len()));
        all.extend(notes.iter().map(|note| {
            format!("  {}. {}: {}   ({})", text(note, "position"), said(note, "by"), safe_text(&clip(&text(note, "text"), 300)), text(note, "id"))
        }));
    }
    if let Some(last) = get(panel, "last").filter(|last| yes(Some(last))) {
        let label = if yes(get(last, "label")) { format!(" {}", said(last, "label")) } else { String::new() };
        all.push(String::new());
        all.push(format!("Last change: {}{label}, {}.", said(last, "by"), ago(get(last, "at"))));
    }
    let asks = items(get(panel, "asks"));
    if !asks.is_empty() {
        all.push(String::new());
        all.push(format!("Asks under the panel: {}", asks.iter().map(|ask| js::quoted(&jsv::safe(Some(ask)))).collect::<Vec<_>>().join(", ")));
    }
    all.join("\n")
}

fn card_text(card: &Value) -> String {
    let category = if yes(get(card, "category")) { format!(" ({})", said(card, "category")) } else { String::new() };
    let not_today = if yes(get(card, "notToday")) { ", put away for today" } else { "" };
    let read = if yes(get(card, "read")) { "Read." } else { "Not read." };
    let source = if yes(get(card, "source")) { format!(" (from the routine {})", said(card, "source")) } else { String::new() };
    let mut all = vec![
        format!("{}   {}", said(card, "title"), text(card, "id")),
        format!(
            "Kind: {}{category}. Status: {}{not_today}. {read} Bot: {}{source}. Space: {}.",
            text(card, "kind"),
            text(card, "status"),
            or_text(card, "bot", "none"),
            jsv::safe(field(get(card, "space"), "name"))
        ),
    ];
    let answer = get(card, "answer").filter(|value| yes(Some(value)));
    let rating = get(card, "rating").filter(|value| yes(Some(value)));
    if answer.is_some() || rating.is_some() {
        let mut said_so = Vec::new();
        if let Some(answer) = answer {
            said_so.push(format!("said {}", js::string(answer)));
        }
        if let Some(rating) = rating {
            let reason = if yes(get(card, "reason")) { format!(" ({})", said(card, "reason")) } else { String::new() };
            said_so.push(format!("thumbs {}{reason}", js::string(rating)));
        }
        all.push(format!("Your answer: {}.", said_so.join(", ")));
    }
    if yes(get(card, "body")) {
        all.push(String::new());
        all.extend(lines(get(card, "body"), "", 30));
    }
    let links = items(get(card, "links"));
    if !links.is_empty() {
        all.extend([String::new(), "Links:".to_owned()]);
        all.extend(links.iter().map(|link| format!("  {}  {}", said(link, "title"), said(link, "url"))));
    }
    all.join("\n")
}

/// The routine as it will be, shown before it is saved. `heading` says what saves it.
fn review_text(review: &Value, heading: &str, place: &str) -> String {
    let mut all = vec![
        heading.to_owned(),
        format!("  {place}"),
        format!("  Bot: {}", said(review, "bot")),
        format!("  When: {}", said(review, "meaning")),
        format!("  Time zone: {}", said(review, "timezone")),
    ];
    for (index, time) in items(get(review, "next")).iter().enumerate() {
        all.push(format!("{}{}", if index == 0 { "  Next: " } else { "        " }, at(Some(time), get(review, "timezone"))));
    }
    if yes(get(review, "fastMinutes")) {
        all.push(format!("  Cost: {}", cost_sentence(get(review, "fastMinutes"))));
    }
    if let Some(replaces) = get(review, "replaces").filter(|replaces| yes(Some(replaces))) {
        all.push(format!("  It replaces the routine that the panel has now: {}{}.", said(replaces, "meaning"), paused(replaces)));
    }
    all.push("  Prompt:".to_owned());
    all.extend(lines(get(review, "prompt"), "      ", 12));
    all.join("\n")
}

/// The mark that the person agreed to a fast schedule, for the call that follows the yes.
fn agreed_fast(review: &Value) -> Vec<Value> {
    if yes(get(review, "fastMinutes")) { vec![json!({"fastSchedule": true})] } else { Vec::new() }
}

// ── What the options say ──

fn days_list(value: &str) -> Vec<String> {
    value.split(|c: char| c == ',' || js::is_space(c)).filter(|day| !day.is_empty()).map(str::to_owned).collect()
}

fn put(map: &mut Map, key: &str, value: Option<&str>) {
    if let Some(value) = value {
        map.insert(key.to_owned(), json!(value));
    }
}

/// `--refresh daily|weekdays|weekly|<cron line>` with `--at`, `--days` and `--timezone`, as a schedule for the socket.
fn refresh_from(context: &Context) -> Result<Map> {
    let when = js::trim(context.opt("refresh").unwrap_or_default()).to_owned();
    let cron = when.chars().any(js::is_space);
    let mut shape = Map::new();
    if cron {
        if context.opt("at").is_some() || context.opt("days").is_some() {
            return Err(usage("--at and --days go with daily, weekdays or weekly, not with a cron line."));
        }
        shape.insert("cron".to_owned(), json!(when));
    } else {
        shape.insert("cadence".to_owned(), json!(when));
        put(&mut shape, "at", context.opt("at"));
        if let Some(days) = context.opt("days") {
            shape.insert("days".to_owned(), json!(days_list(days)));
        }
    }
    put(&mut shape, "timezone", context.opt("timezone"));
    Ok(shape)
}

/// The schedule of `panels routine set` from its options: --cadence with --at and --days, or --cron.
fn schedule_from(context: &Context) -> Result<Map> {
    let cadence = context.opt("cadence");
    let cron = context.opt("cron");
    if cadence.is_none() && cron.is_none() {
        return Err(usage("Say when it refreshes: --cadence daily, weekdays or weekly with --at <HH:MM> (weekly also --days), or --cron <five fields>."));
    }
    if cron.is_some() && (context.opt("at").is_some() || context.opt("days").is_some()) {
        return Err(usage("--at and --days go with --cadence, not with a cron line."));
    }
    let mut shape = Map::new();
    put(&mut shape, "cadence", cadence);
    put(&mut shape, "cron", cron);
    put(&mut shape, "at", context.opt("at"));
    if let Some(days) = context.opt("days") {
        shape.insert("days".to_owned(), json!(days_list(days)));
    }
    put(&mut shape, "timezone", context.opt("timezone"));
    Ok(shape)
}

/// The panel the first word names, whole, by its id or title (`--space` narrows a title).
fn find_panel(context: &Context, reference: &str) -> Result<Value> {
    let mut narrow = Map::new();
    put(&mut narrow, "space", context.opt("space"));
    context.call("panel.get", [json!(reference), Value::Object(narrow)])
}

fn found_one(context: &Context) -> Result<Value> {
    find_panel(context, &one(context, PANEL)?)
}

// ── Spaces ──

fn spaces_list(context: &mut Context) -> Result<i32> {
    let list = context.call("space.list", [])?;
    context.print_with(&list, |list| {
        let rows: Vec<Vec<String>> = items(Some(list)).iter().map(space_row).collect();
        table(&["NAME", "MADE BY", "PANELS", "OPEN CARDS", "PROJECT", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn spaces_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the space (its name or id: `botkins spaces list`).")?;
    let space = context.call("space.get", [json!(reference)])?;
    context.print_with(&space, space_text);
    Ok(Exit::OK)
}

fn spaces_add(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Give the space a name."));
    }
    let space = context.call("space.add", [json!(context.args.join(" "))])?;
    context.print_with(&space, |space| {
        let id = text(space, "id");
        format!(
            "Added the space {} ({id}). Ask a bot for a panel in it with `botkins panels new --space {} --bot <bot> \"<what the panel is for>\"`.",
            said(space, "name"),
            word(get(space, "name"), &id)
        )
    });
    Ok(Exit::OK)
}

fn spaces_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Name the space (its name or id), then give the new name."));
    }
    let space = context.call("space.rename", [json!(context.args[0]), json!(context.args[1..].join(" "))])?;
    context.print_with(&space, |space| format!("The space is now called {}.", said(space, "name")));
    Ok(Exit::OK)
}

fn spaces_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the space (its name or id).")?;
    let found = context.call("space.get", [json!(reference)])?;
    let list = items(get(&found, "panelList"));
    let titles = list
        .iter()
        .take(10)
        .map(|panel| format!("  {}{}", said(panel, "title"), if yes(get(panel, "routine")) { " (has a routine)" } else { "" }))
        .collect::<Vec<_>>()
        .join("\n");
    let panels = get(&found, "panels");
    let has_panels = yes(panels);
    let also = if has_panels {
        format!(", with {}, {} and the chat of updates of each", count(get(&found, "routines"), "routine"), count(get(&found, "views"), "custom view"))
    } else {
        String::new()
    };
    let mut all =
        vec![format!("This deletes the space {} ({}), and with it:", said(&found, "name"), text(&found, "id")), format!("  {}{also}.", count(panels, "panel"))];
    if has_panels {
        let many = number(panels);
        let more = if many > 10.0 { format!("\n  and {} more", js::number(many - 10.0)) } else { String::new() };
        all.push(format!("{titles}{more}"));
    }
    all.push(format!("  {}.", count(field(get(&found, "cards"), "total"), "card")));
    all.push("It cannot be undone.".to_owned());
    context.err(&all.join("\n"));
    if !confirm(context, "Delete the space?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("space.remove", [value_of(&found, "id"), json!({"agreed": true})])?;
    context.print_with(&gone, |gone| {
        format!("Deleted the space {} with {} and {}.", said(gone, "name"), count(get(gone, "panels"), "panel"), count(get(gone, "cards"), "card"))
    });
    Ok(Exit::OK)
}

fn spaces_project(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().filter(|word| !word.is_empty()).cloned().ok_or_else(|| usage("Name the space (its name or id)."))?;
    let to = context.args.get(1).cloned();
    let none = context.flag("none");
    if context.args.len() > 2 || to.is_none() != none {
        return Err(usage("Name one project, or give --none."));
    }
    let space = context.call("space.project", [json!(reference), if none { Value::Null } else { json!(to) }])?;
    context.print_with(&space, |space| match project_name(space) {
        Some(project) => format!("The space {} is in the project {project}.", said(space, "name")),
        None => format!("The space {} is in no project.", said(space, "name")),
    });
    Ok(Exit::OK)
}

fn spaces_ask(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the space (its name or id)."));
    }
    let bot = context.opt("bot").map(str::to_owned).ok_or_else(|| usage("Name the bot to ask with --bot <bot>."))?;
    let message = words_or_file(context, 1, "message")?;
    let mut data = Map::new();
    data.insert("bot".to_owned(), json!(bot));
    data.insert("text".to_owned(), json!(message));
    put(&mut data, "panel", context.opt("panel"));
    let asked = context.call("space.ask", [json!(context.args[0]), Value::Object(data)])?;
    context.print_with(&asked, |done| {
        let panel = get(done, "panel").filter(|panel| yes(Some(panel))).map_or_else(String::new, |panel| format!("the panel {} in ", said(panel, "title")));
        format!(
            "Asked {} about {panel}the space {}. That started a turn of its model. Follow the chat with `botkins chats show {}`.",
            jsv::safe(field(get(done, "bot"), "name")),
            jsv::safe(field(get(done, "space"), "name")),
            text(done, "chatId")
        )
    });
    Ok(Exit::OK)
}

// ── Panels ──

fn panels_list(context: &mut Context) -> Result<i32> {
    let mut narrow = Map::new();
    put(&mut narrow, "space", context.opt("space"));
    put(&mut narrow, "bot", context.opt("bot"));
    let list = context.call("panel.list", [Value::Object(narrow)])?;
    context.print_with(&list, |list| {
        let all = items(Some(list));
        if all.is_empty() { "No panels. Ask a bot for one with `botkins panels new`.".to_owned() } else { panel_table(all) }
    });
    Ok(Exit::OK)
}

fn panels_show(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    context.print_with(&found, panel_text);
    Ok(Exit::OK)
}

fn change(context: &mut Context, found: &Value, what: &str, text: impl FnOnce(&Value) -> String) -> Result<i32> {
    let panel = context.call("panel.change", [value_of(found, "id"), json!(what)])?;
    context.print_with(&panel, text);
    Ok(Exit::OK)
}

fn panels_hide(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    change(context, &found, "hide", |panel| {
        format!("Hid the panel {}. Bring it back with `botkins panels unhide {}`.", said(panel, "title"), word(get(panel, "title"), &text(panel, "id")))
    })
}

fn panels_unhide(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    change(context, &found, "show", |panel| format!("The panel {} is shown.", said(panel, "title")))
}

fn panels_size(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the panel, then the size: small, wide or tall."));
    }
    let found = find_panel(context, &context.args[0])?;
    let size = context.args[1].clone();
    change(context, &found, &size, |panel| format!("The panel {} is {}.", said(panel, "title"), text(panel, "size")))
}

fn panels_order(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the panel, then earlier or later."));
    }
    let found = find_panel(context, &context.args[0])?;
    let direction = context.args[1].clone();
    change(context, &found, &direction, |panel| {
        format!("Moved the panel {} {} in {}.", said(panel, "title"), text(panel, "action"), jsv::safe(field(get(panel, "space"), "name")))
    })
}

fn panels_move(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the panel, then the space to put it in."));
    }
    let found = find_panel(context, &context.args[0])?;
    let standalone = context.flag("standalone");
    let before = context.opt("before");
    if standalone && before.is_some() {
        return Err(usage("Use either --standalone or --before."));
    }
    let mut place = Map::new();
    if standalone {
        place.insert("standalone".to_owned(), json!(true));
    } else {
        put(&mut place, "before", before);
    }
    let panel = context.call("panel.move", [value_of(&found, "id"), json!(context.args[1]), Value::Object(place)])?;
    context.print_with(&panel, |panel| format!("The panel {} is in {}.", said(panel, "title"), jsv::safe(field(get(panel, "space"), "name"))));
    Ok(Exit::OK)
}

fn panels_project(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().filter(|word| !word.is_empty()).cloned().ok_or_else(|| usage(PANEL))?;
    let to = context.args.get(1).cloned();
    let none = context.flag("none");
    if context.args.len() > 2 || to.is_none() != none {
        return Err(usage("Name one project, or give --none."));
    }
    let found = find_panel(context, &reference)?;
    let panel = context.call("panel.project", [value_of(&found, "id"), if none { Value::Null } else { json!(to) }])?;
    context.print_with(&panel, |panel| match project_name(panel) {
        Some(project) => format!("The panel {} is in the project {project}.", said(panel, "title")),
        None => format!("The panel {} is in no project.", said(panel, "title")),
    });
    Ok(Exit::OK)
}

fn panels_refresh(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let panel = context.call("panel.refresh", [value_of(&found, "id")])?;
    context.print_with(&panel, |panel| {
        format!(
            "Started a refresh of the panel {}: a turn of {}'s model. Follow it with `botkins chats show {}`, or `botkins panels show {}` later.",
            said(panel, "title"),
            or_text(panel, "bot", "its bot"),
            jsv::show_or(get(panel, "chatId"), "<chat>"),
            word(get(panel, "title"), &text(panel, "id"))
        )
    });
    Ok(Exit::OK)
}

fn panels_new(context: &mut Context) -> Result<i32> {
    let (Some(space), Some(bot)) = (context.opt("space").map(str::to_owned), context.opt("bot").map(str::to_owned)) else {
        return Err(usage("Name the space with --space <space> and the bot with --bot <bot>."));
    };
    let refresh = context.opt("refresh").is_some();
    if !refresh && ["at", "days", "timezone"].iter().any(|name| context.opt(name).is_some()) {
        return Err(usage("--at, --days and --timezone go with --refresh."));
    }
    let sentence = words_or_file(context, 0, "sentence")?;
    let mut data = Map::new();
    data.insert("space".to_owned(), json!(space));
    data.insert("bot".to_owned(), json!(bot));
    data.insert("text".to_owned(), json!(sentence));
    if context.flag("standalone") {
        data.insert("standalone".to_owned(), json!(true));
    }
    put(&mut data, "start", context.opt("start"));
    put(&mut data, "project", context.opt("project"));
    let mut review = None;
    if refresh {
        let schedule = refresh_from(context)?;
        data.insert("refresh".to_owned(), Value::Object(schedule.clone()));
        let mut spec = schedule;
        spec.insert("bot".to_owned(), json!(bot));
        spec.insert("prompt".to_owned(), json!(sentence));
        let shown = context.call("panel.routine.review", [Value::Null, Value::Object(spec)])?;
        context.err(&review_text(
            &shown,
            "This starts a turn of a bot's model that makes a new panel, and then refreshes it on a schedule with nobody watching. The routine will be saved as:",
            &format!("Panel: new, in the space {}, from your sentence", safe_text(&space)),
        ));
        if !confirm(context, "Make the panel and its routine?")? {
            return Ok(Exit::FAILED);
        }
        review = Some(shown);
    }
    let mut args = vec![Value::Object(data)];
    args.extend(review.as_ref().map(agreed_fast).unwrap_or_default());
    let made = context.call_with("panel.new", args)?;
    context.print_with(&made, |done| {
        let chat = text(done, "chatId");
        let after = if yes(get(done, "routine")) { " Once the bot has published the panel, it gets the routine." } else { "" };
        [
            format!(
                "Started a chat {chat} with {} to make a new panel in {}. That started a turn of its model.{after}",
                jsv::safe(field(get(done, "bot"), "name")),
                jsv::safe(field(get(done, "space"), "name"))
            ),
            format!("Follow it with `botkins chats show {chat}`. The panel is in `botkins panels list` when the bot has published it."),
        ]
        .join("\n")
    });
    Ok(Exit::OK)
}

fn panels_ask(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage(PANEL));
    }
    let bot = context.opt("bot").map(str::to_owned).ok_or_else(|| usage("Name the bot to ask with --bot <bot>."))?;
    let message = words_or_file(context, 1, "message")?;
    let found = find_panel(context, &context.args[0])?;
    let asked = context.call("panel.ask", [value_of(&found, "id"), json!({"bot": bot, "text": message})])?;
    context.print_with(&asked, |done| {
        format!(
            "Asked {} about the panel {}. That started a turn of its model. Follow the chat with `botkins chats show {}`.",
            jsv::safe(field(get(done, "bot"), "name")),
            jsv::safe(field(get(done, "panel"), "title")),
            text(done, "chatId")
        )
    });
    Ok(Exit::OK)
}

fn panels_remove(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let mut all = vec![
        format!(
            "This deletes the panel {} ({}) from the space {}, with:",
            said(&found, "title"),
            text(&found, "id"),
            jsv::safe(field(get(&found, "space"), "name"))
        ),
        format!(
            "  its content ({}, {}){}.",
            counted(length(get(&found, "blocks")), "block"),
            count(get(&found, "views"), "custom view"),
            if yes(get(&found, "state")) { " and its saved state" } else { "" }
        ),
    ];
    let notes = length(get(&found, "notes"));
    if notes > 0 {
        all.push(format!("  its {}.", counted(notes, "note")));
    }
    if let Some(routine) = get(&found, "routine").filter(|routine| yes(Some(routine))) {
        all.push(format!("  its routine: {}, with its prompt.", said(routine, "meaning")));
    }
    all.push("It cannot be undone.".to_owned());
    context.err(&all.join("\n"));
    if !confirm(context, "Delete the panel?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("panel.remove", [value_of(&found, "id"), json!({"agreed": true})])?;
    context.print_with(&gone, |gone| format!("Deleted the panel {}.", said(gone, "title")));
    Ok(Exit::OK)
}

fn next_run(panel: &Value) -> String {
    let routine = get(panel, "routine");
    at(field(routine, "nextAt"), field(routine, "timezone"))
}

fn routine_set(context: &mut Context) -> Result<i32> {
    let reference = one(context, PANEL)?;
    let given = context.opt("prompt").map(str::to_owned);
    let file = context.opt("file").map(str::to_owned);
    if given.is_some() && file.is_some() {
        return Err(usage("Give the prompt with --prompt or with --file, not both."));
    }
    let prompt = match (given, file) {
        (Some(prompt), _) => Some(prompt),
        (None, Some(file)) => Some(tidy(&text_from(context, &file, "prompt file")?)),
        (None, None) => None,
    };
    let Some(prompt) = prompt.filter(|prompt| !js::trim(prompt).is_empty()) else {
        return Err(usage("Give the prompt: --prompt <text>, or --file <path> (\"-\" reads standard input). The prompt is what the bot does at each refresh."));
    };
    let found = find_panel(context, &reference)?;
    let mut spec = schedule_from(context)?;
    spec.insert("prompt".to_owned(), json!(prompt));
    let spec = Value::Object(spec);
    let review = context.call("panel.routine.review", [value_of(&found, "id"), spec.clone()])?;
    context.err(&review_text(
        &review,
        "This runs the panel's bot on a schedule, with nobody watching. The routine will be saved as:",
        &format!("Panel: {} ({})", said(&found, "title"), jsv::safe(field(get(&found, "space"), "name"))),
    ));
    if !confirm(context, "Save the routine?")? {
        return Ok(Exit::FAILED);
    }
    let mut args = vec![value_of(&found, "id"), spec];
    args.extend(agreed_fast(&review));
    let panel = context.call_with("panel.routine.set", args)?;
    context.print_with(&panel, |panel| {
        format!(
            "Saved the routine of the panel {}: {}. It runs next at {}.",
            said(panel, "title"),
            jsv::safe(field(get(panel, "routine"), "meaning")),
            next_run(panel)
        )
    });
    Ok(Exit::OK)
}

fn routine_pause(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let panel = context.call("panel.routine.pause", [value_of(&found, "id")])?;
    context.print_with(&panel, |panel| {
        format!(
            "Paused the routine of the panel {}. Turn it on with `botkins panels routine resume {}`.",
            said(panel, "title"),
            word(get(panel, "title"), &text(panel, "id"))
        )
    });
    Ok(Exit::OK)
}

fn routine_resume(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let routine = get(&found, "routine");
    let fast = field(routine, "fastMinutes").filter(|fast| yes(Some(fast)));
    if let Some(minutes) = fast {
        context.err(&format!(
            "This turns on the routine of the panel {}, which runs a bot on a schedule with nobody watching:\n  When: {}\n  Cost: {}",
            said(&found, "title"),
            jsv::safe(field(routine, "meaning")),
            cost_sentence(Some(minutes))
        ));
        if !confirm(context, "Turn the routine on?")? {
            return Ok(Exit::FAILED);
        }
    }
    let mut args = vec![value_of(&found, "id")];
    if fast.is_some() {
        args.push(json!({"fastSchedule": true}));
    }
    let panel = context.call_with("panel.routine.resume", args)?;
    context.print_with(&panel, |panel| format!("The routine of the panel {} is on. It runs next at {}.", said(panel, "title"), next_run(panel)));
    Ok(Exit::OK)
}

fn routine_remove(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let Some(routine) = get(&found, "routine").filter(|routine| yes(Some(routine))) else {
        return Err(CliError::new(format!("The panel {} has no routine.", said(&found, "title"))));
    };
    let mut all = vec![format!("This takes away the routine of the panel {}, with its prompt:", said(&found, "title"))];
    all.extend(routine_lines(routine).iter().map(|line| format!("  {line}")));
    context.err(&all.join("\n"));
    if !confirm(context, "Remove the routine?")? {
        return Ok(Exit::FAILED);
    }
    let panel = context.call("panel.routine.remove", [value_of(&found, "id"), json!({"agreed": true})])?;
    context.print_with(&panel, |panel| format!("Removed the routine of the panel {}.", said(panel, "title")));
    Ok(Exit::OK)
}

/// `JSON.parse(raw)`: the value, or V8's words for what is wrong.
fn parse(raw: &str) -> std::result::Result<Value, String> {
    if let Some(why) = crate::jsonerr::message(raw) {
        return Err(why);
    }
    js::parse(raw).map_err(|error| crate::client::json_message(raw, &error))
}

fn panels_set_state(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().filter(|word| !word.is_empty()).cloned().filter(|_| context.args.len() <= 3).ok_or_else(|| usage(PANEL))?;
    let key = context.args.get(1).cloned();
    let value = context.args.get(2).cloned();
    let remove = context.flag("remove");
    let patch = if let Some(file) = context.opt("file").map(str::to_owned) {
        if key.is_some() || remove {
            return Err(usage("--file takes a JSON object of keys: give no key and no value with it."));
        }
        let patch = text_from(context, &file, "state file")
            .map_err(|error| error.message)
            .and_then(|raw| parse(&raw))
            .map_err(|why| usage(format!("The state file is not JSON: {why}")))?;
        if !patch.is_object() {
            return Err(usage("The state file holds a JSON object of the keys to set."));
        }
        patch
    } else {
        let Some(key) = key else { return Err(usage("Name the key to set, or give --file.")) };
        let mut patch = Map::new();
        if remove {
            if value.is_some() {
                return Err(usage("--remove takes no value."));
            }
            patch.insert(key, Value::Null);
        } else {
            let Some(value) = value else {
                return Err(usage(format!("Give the value for {}, or --remove to take the key away.", js::quoted(&safe_text(&key)))));
            };
            let parsed = parse(&value).unwrap_or_else(|_| json!(value));
            patch.insert(key, parsed);
        }
        Value::Object(patch)
    };
    let found = find_panel(context, &reference)?;
    let label = context.opt("label").map_or(Value::Null, |label| json!(label));
    let done = context.call("panel.state", [value_of(&found, "id"), patch, label])?;
    context.print_with(&done, |done| {
        let keys = items(get(done, "keys"));
        let keys = if keys.is_empty() { "none".to_owned() } else { keys.iter().map(|key| jsv::safe(Some(key))).collect::<Vec<_>>().join(", ") };
        format!("Changed the state of the panel {} (revision {}). Its keys: {keys}.", jsv::safe(field(get(done, "panel"), "title")), text(done, "rev"))
    });
    Ok(Exit::OK)
}

fn panels_note(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage(PANEL));
    }
    let words = words_or_file(context, 1, "note")?;
    let found = find_panel(context, &context.args[0])?;
    let done = context.call("panel.note", [value_of(&found, "id"), json!(words)])?;
    context.print_with(&done, |done| {
        format!("Wrote a note on the panel {} ({}).", jsv::safe(field(get(done, "panel"), "title")), show(field(get(done, "note"), "id")))
    });
    Ok(Exit::OK)
}

fn panels_remove_note(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the panel, then the note (its id or number)."));
    }
    let found = find_panel(context, &context.args[0])?;
    let named = context.args[1].clone();
    let notes = items(get(&found, "notes"));
    let id_of = |note: &Value| get(note, "id").and_then(Value::as_str).map(str::to_owned);
    let position = js::to_number(&json!(named));
    let target = notes
        .iter()
        .find(|note| id_of(note).as_deref() == Some(named.as_str()))
        .or_else(|| (position.is_finite() && position.fract() == 0.0 && position >= 1.0).then(|| notes.get(position as usize - 1)).flatten())
        .or_else(|| notes.iter().find(|note| id_of(note).is_some_and(|id| id.starts_with(&named))));
    let what = target.map_or_else(
        || "a note".to_owned(),
        |note| {
            let body = jsv::show_or(get(note, "text"), "");
            format!("the note {} by {}: {}", text(note, "id"), or_text(note, "by", "someone"), js::quoted(&safe_text(js::head(&body, 200))))
        },
    );
    context.err(&format!("This removes {what} from the panel {}. It cannot be got back.", said(&found, "title")));
    if !confirm(context, "Remove the note?")? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("panel.noteRemove", [value_of(&found, "id"), json!(named), json!({"agreed": true})])?;
    context.print_with(&done, |done| format!("Removed the note {} from the panel {}.", text(done, "removed"), jsv::safe(field(get(done, "panel"), "title"))));
    Ok(Exit::OK)
}

/// The panel and the SQL of `db-query` and `db-exec`, with the call made.
fn database(context: &mut Context, method: &str, what: &str) -> Result<Value> {
    if context.args.len() < 2 {
        return Err(usage(what));
    }
    let found = find_panel(context, &context.args[0])?;
    let sql = context.args[1..].join(" ");
    let params = match context.opt("params") {
        Some(params) => parse(params).map_err(|why| usage(format!("Invalid --params JSON: {why}")))?,
        None => Value::Null,
    };
    context.call(method, [value_of(&found, "id"), json!(sql), params])
}

fn panels_db_query(context: &mut Context) -> Result<i32> {
    let result = database(context, "panel.dbQuery", "Name the panel and give a SQL SELECT statement.")?;
    context.print_with(&result, |out| {
        let rows = items(get(out, "rows"));
        if rows.is_empty() {
            return "No rows.".to_owned();
        }
        let columns: Vec<String> = items(get(out, "columns")).iter().map(js::string).collect();
        let rows: Vec<Vec<String>> = rows.iter().map(|row| columns.iter().map(|column| safe_text(&jsv::show_or(get(row, column), ""))).collect()).collect();
        table(&columns, &rows)
    });
    Ok(Exit::OK)
}

fn panels_db_exec(context: &mut Context) -> Result<i32> {
    let result = database(context, "panel.dbExec", "Name the panel and give a SQL statement.")?;
    context.print_with(&result, |done| {
        let one = get(done, "changes").and_then(Value::as_f64) == Some(1.0);
        format!("Updated panel database ({} change{}).", text(done, "changes"), if one { "" } else { "s" })
    });
    Ok(Exit::OK)
}

fn panels_versions(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let result = context.call("panel.versions", [value_of(&found, "id")])?;
    context.print_with(&result, |out| {
        let versions = items(get(out, "versions"));
        if versions.is_empty() {
            return "No saved versions.".to_owned();
        }
        let rows: Vec<Vec<String>> = versions
            .iter()
            .map(|version| {
                vec![
                    jsv::cell(get(version, "id")),
                    if yes(get(version, "live")) { "yes" } else { "" }.to_owned(),
                    if yes(get(version, "hasDbSnapshot")) { "yes" } else { "no" }.to_owned(),
                    ago(get(version, "createdAt")),
                ]
            })
            .collect();
        table(&["VERSION", "LIVE", "DB SNAPSHOT", "CREATED"], &rows)
    });
    Ok(Exit::OK)
}

fn panels_rollback(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the panel and the version id (such as v1)."));
    }
    let found = find_panel(context, &context.args[0])?;
    let version = context.args[1].clone();
    context.err(&format!("This rolls back the panel {} to {}, restoring its HTML and paired database snapshot.", said(&found, "title"), safe_text(&version)));
    if !confirm(context, "Roll back panel?")? {
        return Ok(Exit::FAILED);
    }
    let result = context.call("panel.rollback", [value_of(&found, "id"), json!(version), json!({"agreed": true})])?;
    context.print_with(&result, |done| {
        format!(
            "Rolled back {} to {}{}",
            jsv::safe(field(get(done, "panel"), "title")),
            text(done, "versionId"),
            if yes(get(done, "restoredDb")) { " (restored database snapshot)." } else { "." }
        )
    });
    Ok(Exit::OK)
}

fn panels_snapshot(context: &mut Context) -> Result<i32> {
    let found = found_one(context)?;
    let result = context.call("panel.snapshot", [value_of(&found, "id")])?;
    context.print_with(&result, |done| jsv::cell(get(done, "html")));
    Ok(Exit::OK)
}

// ── Cards ──

fn cards_list(context: &mut Context) -> Result<i32> {
    let status = context.opt("status").unwrap_or("open").to_owned();
    let mut narrow = Map::new();
    put(&mut narrow, "space", context.opt("space"));
    put(&mut narrow, "kind", context.opt("kind"));
    put(&mut narrow, "status", Some(status.as_str()).filter(|status| *status != "all"));
    put(&mut narrow, "bot", context.opt("bot"));
    let list = context.call("card.list", [Value::Object(narrow)])?;
    context.print_with(&list, |cards| {
        let cards = items(Some(cards));
        if cards.is_empty() { format!("No {}cards.", if status == "all" { String::new() } else { format!("{status} ") }) } else { card_table(cards, true) }
    });
    Ok(Exit::OK)
}

fn cards_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the card (its title or id: `botkins cards list`).")?;
    let card = context.call("card.get", [json!(reference)])?;
    context.print_with(&card, card_text);
    Ok(Exit::OK)
}

fn cards_act(context: &mut Context) -> Result<i32> {
    let word = |index: usize| context.args.get(index).filter(|word| !word.is_empty()).cloned();
    let (Some(reference), Some(action)) = (word(0), word(1)) else { return Err(usage("Name the card, then the action.")) };
    if context.args.len() > 3 {
        return Err(usage("Name the card, then the action."));
    }
    let value = context.args.get(2).map_or(Value::Null, |value| json!(value));
    let mut args = vec![json!(reference), json!(action), value];
    if action == "delete" {
        let found = context.call("card.get", [json!(reference)])?;
        context.err(&format!("This deletes the {} card {} ({}). It cannot be undone.", text(&found, "kind"), said(&found, "title"), text(&found, "id")));
        if !confirm(context, "Delete the card?")? {
            return Ok(Exit::FAILED);
        }
        args.push(json!({"agreed": true}));
    }
    let done = context.call_with("card.act", args)?;
    context.print_with(&done, |result| {
        let title = jsv::safe(field(get(result, "card"), "title"));
        if yes(get(result, "deleted")) {
            return format!("Deleted the card {title}.");
        }
        let made = get(result, "created")
            .filter(|created| yes(Some(created)))
            .map_or_else(String::new, |created| format!(" The new goal is {} ({}).", said(created, "title"), text(created, "id")));
        format!("Done: {action} on the card {title} (now {}).{made}", show(field(get(result, "card"), "status")))
    });
    Ok(Exit::OK)
}

fn cards_brief(context: &mut Context) -> Result<i32> {
    let brief = context.call("card.brief", [])?;
    context.print_with(&brief, |result| if yes(get(result, "text")) { text(result, "text") } else { "No Feed Brief set.".to_owned() });
    Ok(Exit::OK)
}

fn cards_set_brief(context: &mut Context) -> Result<i32> {
    let clear = context.flag("clear");
    if !clear && context.args.is_empty() {
        return Err(usage("Give the Feed Brief text, or pass --clear."));
    }
    let value = if clear { String::new() } else { context.args.join(" ") };
    let saved = context.call("card.setBrief", [json!(value)])?;
    context.print_with(&saved, |result| jsv::cell(get(result, "message")));
    Ok(Exit::OK)
}

// ── Goals ──

fn goals_add(context: &mut Context) -> Result<i32> {
    let title = js::trim(&context.args.join(" ")).to_owned();
    if title.is_empty() {
        return Err(usage("Give a goal title."));
    }
    let mut data = Map::new();
    data.insert("title".to_owned(), json!(title));
    for name in ["body", "category", "parent", "bot"] {
        put(&mut data, name, context.opt(name));
    }
    let created = context.call("goal.create", [Value::Object(data)])?;
    context.print_with(&created, |goal| {
        let under = if yes(get(goal, "parentGoalId")) { format!(" under {}", text(goal, "parentGoalId")) } else { String::new() };
        format!("Created goal {} ({}){under}.", said(goal, "title"), text(goal, "id"))
    });
    Ok(Exit::OK)
}

fn goal_text(detail: &Value) -> String {
    let mut all = vec![card_text(get(detail, "goal").unwrap_or(&Value::Null))];
    let subgoals = items(get(detail, "subgoals"));
    if !subgoals.is_empty() {
        all.extend([String::new(), "Subgoals:".to_owned()]);
        all.extend(subgoals.iter().map(|goal| format!("  - [{}] {} ({})", text(goal, "status"), said(goal, "title"), text(goal, "id"))));
    }
    if let Some(study) = get(detail, "study").filter(|study| yes(Some(study))) {
        let part = |key: &str| get(study, key).filter(|value| yes(Some(value))).map_or_else(|| "n/a".to_owned(), |value| jsv::safe(Some(value)));
        all.extend([String::new(), "Study state:".to_owned(), format!("  Standing: {}", part("standing")), format!("  Next step: {}", part("nextStep"))]);
    }
    let progress = get(detail, "progress");
    let entries = items(field(progress, "entries"));
    if !entries.is_empty() {
        all.extend([String::new(), format!("Recent progress ({} total):", show(field(progress, "total")))]);
        all.extend(entries.iter().map(|entry| {
            let day = get(entry, "at").and_then(Value::as_str).map_or("", |at| js::head(at, 10));
            format!("  - {} {}", safe_text(day), said(entry, "text"))
        }));
    }
    let briefs = items(get(detail, "briefs"));
    if !briefs.is_empty() {
        all.extend([String::new(), "Goal Briefing Letters:".to_owned()]);
        all.extend(briefs.iter().map(|brief| format!("  - {}{}", text(brief, "date"), if yes(get(brief, "read")) { " (read)" } else { " (unread)" })));
    }
    all.join("\n")
}

fn goals_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the goal (its title or id: `botkins cards list --kind goal`).")?;
    let mut options = Map::new();
    if let Some(limit) = context.opt("limit") {
        let limit = js::to_number(&json!(limit));
        if limit.is_finite() && limit.fract() == 0.0 && limit > 0.0 {
            options.insert("progressLimit".to_owned(), bk_base::json::number(limit));
        }
    }
    options.insert("includeBriefText".to_owned(), json!(true));
    let detail = context.call("goal.read", [json!(reference), Value::Object(options)])?;
    context.print_with(&detail, goal_text);
    Ok(Exit::OK)
}

fn goals_progress(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned().unwrap_or_default();
    let entry = js::trim(&context.args.iter().skip(1).cloned().collect::<Vec<_>>().join(" ")).to_owned();
    if reference.is_empty() || entry.is_empty() {
        return Err(usage("Name the goal and the progress note."));
    }
    let mut data = Map::new();
    data.insert("text".to_owned(), json!(entry));
    let tags: Vec<String> = context.opt("tags").unwrap_or_default().split(',').map(js::trim).filter(|tag| !tag.is_empty()).map(str::to_owned).collect();
    if !tags.is_empty() {
        data.insert("tags".to_owned(), json!(tags));
    }
    let result = context.call("goal.progress", [json!(reference), Value::Object(data)])?;
    context
        .print_with(&result, |result| format!("Logged progress ({} total): {}", text(result, "progressCount"), jsv::safe(field(get(result, "entry"), "text"))));
    Ok(Exit::OK)
}

fn goals_doc(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the goal."));
    }
    let body = words_or_file(context, 1, "GOAL.md text")?;
    let saved = context.call("goal.doc", [json!(context.args[0]), json!(body)])?;
    context.print(&saved, "Saved GOAL.md.");
    Ok(Exit::OK)
}

fn goals_note(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Name the goal and note filename."));
    }
    let body = words_or_file(context, 2, "note text")?;
    let saved = context.call("goal.note", [json!(context.args[0]), json!(context.args[1]), json!(body)])?;
    context.print_with(&saved, |result| format!("Saved note {}.", said(result, "path")));
    Ok(Exit::OK)
}

fn goals_letter_read(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the goal and letter date (YYYY-MM-DD)."));
    }
    let read = !context.flag("unread");
    let result = context.call("goal.letterRead", [json!(context.args[0]), json!(context.args[1]), json!(read)])?;
    context.print_with(&result, |result| format!("Marked letter {} as {}.", text(result, "date"), if yes(get(result, "read")) { "read" } else { "unread" }));
    Ok(Exit::OK)
}

fn goals_leads(context: &mut Context) -> Result<i32> {
    let bot = one(context, "Name the bot.")?;
    let result = context.call("goal.leads", [json!(bot), json!(context.flag("all"))])?;
    context.print_with(&result, |result| {
        let leads = items(get(result, "leads"));
        if leads.is_empty() {
            return format!("No inferred goal leads for {}.", jsv::safe(field(get(result, "bot"), "name")));
        }
        let rows: Vec<Vec<String>> = leads
            .iter()
            .map(|lead| {
                vec![jsv::cell(get(lead, "id")), jsv::cell(get(lead, "state")), jsv::show_or(get(lead, "confidence"), ""), or_text(lead, "candidate", "")]
            })
            .collect();
        table(&["ID", "STATE", "CONF", "CANDIDATE"], &rows)
    });
    Ok(Exit::OK)
}

fn goals_lead_respond(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give <bot> <leadId> <convert|dismiss>."));
    }
    let mut options = Map::new();
    put(&mut options, "category", context.opt("category").filter(|category| !category.is_empty()));
    let lead = context.args[1].clone();
    let result = context.call("goal.leadRespond", [json!(context.args[0]), json!(lead), json!(context.args[2]), Value::Object(options)])?;
    context.print_with(&result, |result| match get(result, "goal").filter(|goal| yes(Some(goal))) {
        Some(goal) => format!("Converted lead into goal {} ({}).", said(goal, "title"), text(goal, "id")),
        None => format!("Dismissed lead {}.", safe_text(&lead)),
    });
    Ok(Exit::OK)
}
