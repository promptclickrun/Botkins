//! The commands of `desktop/cli/commands/chats.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::workspace::{approval_action, question_answer, worker_label},
    context::Context,
    input::{confirm, read_all},
    jsv::{self, field, get, items, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::read_text,
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/chats.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("workers", Node::group("See, message and stop subagents, teammates, tasks and background commands", vec![
                ("list", Node::leaf("List the workers and background commands that work now or ended lately", "botkins workers list [--chat <chat>]", workers_list)
                    .details("STATUS is working, waiting on you, waiting for review, waiting for another task, queued, finished, failed or stopped. TIME is how long it worked. The time a task waited isn't in it.")
                    .options(vec![Opt::text("chat", "chat", "Only the workers of this chat")])),
                ("show", Node::leaf("Show one worker: its task, its steps and its result", "botkins workers show <id>", workers_show)),
                ("message", Node::leaf("Write to a subagent or delegated teammate", "botkins workers message <id> <text>…", workers_message)
                    .details("A message steers an active worker when supported or waits for its next turn. After completion it continues the same thread. The reply goes back to the chat that started it. Tasks and router workers do not take messages.")
                    .arguments(json!([{"name":"id","required":true},{"name":"text","required":true,"many":true}]))),
                ("stop", Node::leaf("Stop a worker that runs", "botkins workers stop <id>", workers_stop)
                    .details("The chat that started it goes on. For an MCP task this requests cancellation. Check the final status with workers show.")),
            ])
                .details("See active and recent jobs, plus ongoing teammate threads (delegate_teammate). Use a job ID or thread ID to open a thread, send a message or stop active work.")),
        ("chats", Node::group("Manage chats: rename, fork, delete, group chats, waiting messages and sections", vec![
                ("list", Node::leaf("List the chats, newest first", "botkins chats list [--bot <bot>]", chats_list)
                    .options(vec![Opt::text("bot", "bot", "Only this bot's chats")])),
                ("search", Node::leaf("Search the messages of every chat", "botkins chats search <words>… [--bot <bot>] [--chat <chat>] [--since <date>] [--before <date>] [--role user|assistant] [--limit <n>]", chats_search)
                    .options(vec![Opt::text("bot", "bot", "Only this bot's chats"), Opt::text("chat", "chat", "Only this chat"), Opt::text("since", "date", "Only messages from this ISO 8601 date on"), Opt::text("before", "date", "Only messages before this ISO 8601 date"), Opt::text("role", "user|assistant", "Only the person's messages, or only the bots'"), Opt::text("limit", "n", "How many results (1 to 30, default 10)")])
                    .details("Every word must appear in a message; put a phrase in quotes to keep it whole. Results are best and newest first, with the chat, the message's index and a snippet.")),
                ("pending", Node::leaf("List pending requests, including those from a chat's workers", "botkins chats pending [--chat <id>]", chats_pending)
                    .options(vec![Opt::text("chat", "id", "Only requests for this exact chat id")])
                    .details("Use a request id with chats approve or chats answer. Open the app for forms, groups and private requests.")),
                ("answer", Node::leaf("Answer one pending question at a terminal", "botkins chats answer <request-id>", chats_answer)
                    .details("Use the exact id from chats pending. Your answer is read at a terminal. An empty line leaves the question open.")),
                ("approve", Node::leaf("Approve or deny a pending request by chat id, node-job id or request id", "botkins chats approve <id>", chats_approve)),
                ("show", Node::leaf("Show one chat", "botkins chats show <chat>", chats_show)),
                ("goal", Node::leaf("Show or change the goal of one chat", "botkins chats goal <chat> [show|start|edit|pause|resume|stop] [--title <title>] [--description <text>] [--link <url>]… [--yes]", chats_goal)
                    .options(vec![Opt::text("title", "title", "Goal title for start or edit"), Opt::text("description", "text", "What the bot should accomplish"), Opt::many("link", "url", "Repeat for each reference link"), Opt::flag("yes", "Don't ask first")])
                    .details("Start and edit take the full objective. Active goals can use more model turns. Pause keeps the goal. Stop clears it and asks first. Without an action, show the goal.")),
                ("messages", Node::leaf("Print a chat's latest messages, oldest first", "botkins chats messages <chat> [--last <n>] [--role user|assistant]", chats_messages)
                    .options(vec![Opt::text("last", "n", "How many messages, 1 to 100 (10)"), Opt::text("role", "role", "Only the person's (user) or the bot's (assistant)")])
                    .details("Each message has its index, role, text and time. Check from in --json: a bot's live update or an outside agent's message has role user but did not come from a person.")),
                ("export", Node::leaf("Export a chat's transcript as Markdown, plain text or CSV", "botkins chats export <chat> [--format md|txt|csv] [--output <file>] [--include-tools] [--fork <id>] [--yes]", chats_export)
                    .options(vec![Opt::text("format", "md|txt|csv", "The file's format (md)"), Opt::text("output", "file", "Write the transcript to this file. Without it the transcript goes to standard output"), Opt::flag("include-tools", "Add each reply's tool calls as short lines under it"), Opt::text("fork", "id", "A Main chat's fork, by its id or its name. Without it, the active fork"), Opt::flag("yes", "Don't ask first")])
                    .details("Each message is one turn, labeled Human or Agent with the speaker's name and the time in this computer's time zone. Progress messages, tool calls, reactions and Botkins' own notes are left out; a card is one line and a file is named, not put in. A CSV has the columns index, timestamp, role, speaker, text and attachments, and starts with a byte order mark so that Excel reads it as UTF-8. --json prints the turns as data instead of the file. A file that is there already is overwritten only after a yes (--yes when there is no terminal). A new file can be read by you only.")),
                ("rename", Node::leaf("Give a chat another title", "botkins chats rename <chat> <title>…", chats_rename)
                    .details("A title starts with a dash only after `--`. A title is up to 120 characters.")),
                ("regenerate-title", Node::leaf("Summarize a chat into a new title", "botkins chats regenerate-title <chat>", chats_regenerate_title)
                    .details("Uses the same summarizer as Regenerate title in the app, even when automatic naming is off. It doesn't add a turn to the chat.")),
                ("delete", Node::leaf("Delete a chat, with its messages and its runs", "botkins chats delete <chat> [--yes]", chats_delete)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("This cannot be undone. A chat that is working is refused: stop it first.")),
                ("react", Node::leaf("React to a message with one emoji", "botkins chats react <chat> <message-index> <emoji>", chats_react)),
                ("card", Node::leaf("Dispatch or dismiss a workflow action card in a chat", "botkins chats card <chat> <card-id-or-index> <dispatch|dismiss>", chats_card)),
                ("fork", Node::leaf("Make a new chat that holds this one up to a message", "botkins chats fork <chat> [--at <number>]", chats_fork)
                    .options(vec![Opt::text("at", "number", "The message to fork from, counted from 0 as `botkins chat` read counts them. Without it, the last message")])
                    .details("The new chat is of the same bot and starts with the conversation up to that message. A group chat cannot be forked, and a chat that is working must finish first.")),
                ("reset", Node::leaf("Clear a Main chat's context in place; its messages stay on screen", "botkins chats reset <chat>", chats_reset)),
                ("switch-fork", Node::leaf("Resume a saved fork in the same Main chat (chats show lists its forks)", "botkins chats switch-fork <chat> <fork-id>", chats_switch_fork)),
                ("compact", Node::leaf("Summarize a chat's conversation to make room (the runtime's /compact)", "botkins chats compact <chat>", chats_compact)
                    .details("This starts a turn of the chat's model, as the window's compact button does. The command ends when the turn has started; `botkins chat <bot> --chat <id>` shows how it goes.")),
                ("flags", Node::leaf("Pin, archive or mark a chat as read or unread", "botkins chats flags <chat> [--pin | --unpin] [--archive | --unarchive] [--read | --unread]", chats_flags)
                    .options(vec![Opt::flag("pin", "Pin the chat"), Opt::flag("unpin", "Take the pin away"), Opt::flag("archive", "Archive the chat"), Opt::flag("unarchive", "Bring the chat back from the archive"), Opt::flag("read", "Mark the chat as read"), Opt::flag("unread", "Mark the chat as unread")])),
                ("read", Node::leaf("Mark one or more chats as read", "botkins chats read [<chat>…] [--bot <bot>] [--all]", chats_read)
                    .options(vec![Opt::text("bot", "bot", "Mark every unread chat of this bot as read"), Opt::flag("all", "Mark every unread chat as read")])),
                ("project", Node::leaf("Put a chat in a project, or take it out, and set how it works there", "botkins chats project <chat> [<project> | --none] [--folder <path>] [--mode <mode>] [--yes]", chats_project)
                    .options(vec![Opt::text("folder", "path", "A folder in the project"), Opt::flag("none", "Take the chat out of its project"), Opt::text("mode", "mode", "default, plan or yolo"), Opt::flag("yes", "Don't ask first. Needed for --mode yolo when there is no terminal")])
                    .details("A mode applies in a project that has a folder. `plan` makes a plan first. `yolo` gives each request of the bot in this chat a yes with no question, but for a request that leaves the sandbox. So `--mode yolo` shows the chat, the project and its folder first, on standard error, and asks. With no terminal it needs --yes. A chat that is in the mode yolo and stays so (a new project, or the mode given again) asks the same. `default` and `plan` ask nothing. A moved conversation carries its transcript to the new folder. Without a project and without --none, the chat keeps its project and only the mode changes.")),
                ("channel", Node::group("Keep a conversation about one topic with one or more bots", vec![
                    ("create", Node::leaf("Start a channel with a Lead and up to five other bots", "botkins chats channel create <title> <lead> [<bot>…] [--purpose <text>]", chats_channel_create)
                        .options(vec![Opt::text("purpose", "text", "What this channel is for")])
                        .details("The first bot is the Lead. A specialist can answer a clear request. The Lead answers when it’s unclear who should reply. Use @ to ask one or more bots, or @everyone. Bots can @mention each other to hand off.")),
                    ("edit", Node::leaf("Change a channel's title, purpose or team and keep its history", "botkins chats channel edit <chat> [<lead> [<bot>…]] [--title <text>] [--purpose <text>] [--yes]", chats_channel_edit)
                        .options(vec![Opt::text("title", "text", "The new channel title"), Opt::text("purpose", "text", "The new purpose. An empty string clears it"), Opt::flag("yes", "Don't ask first")])
                        .details("To change the team, name everyone who should stay or join, Lead first. Leave the team out to keep it.")),
                    ("work", Node::leaf("A channel's goals, Lead, Brief, history and GitHub repository", "botkins chats channel work <channel> <action> [<value>] [--text <text>] [--done] [--base <branch>] [--accept]", chats_channel_work)
                        .options(vec![Opt::text("text", "text", "The goal's or the Brief's words"), Opt::flag("done", "The goal is reached"), Opt::text("base", "branch", "The branch to follow when the repository has no main"), Opt::flag("accept", "Accept a base branch whose history was rewritten")])
                        .details("Actions: goals, goal [<goal>], goal-remove <goal>, lead <bot>, brief, history, restore <version>, repo, repositories, repo-attach <owner/repo>, repo-detach, repo-sync, repo-resolve <thread id>.")),
                ])),
                ("group", Node::leaf("Start a group chat of 2 to 6 bots", "botkins chats group <bot> <bot> [<bot>…] [--title <text>]", chats_group)
                    .options(vec![Opt::text("title", "text", "The chat's title. Without it, the bots' names")])
                    .details("Each bot is named once, by its name or id. Everyone answers in turn, or only the bots that a message names with @. A group chat takes text only. Then talk in it with `botkins chat <bot> --chat <id>`.")),
                ("retry", Node::leaf("Send the message of a stopped or failed turn again", "botkins chats retry <chat>", chats_retry)
                    .details("This starts a turn of the chat's model, with the same message as before: the chat's latest turn. `botkins chats show <chat> --json` names that turn (`latestTurn`). A chat that is working is refused.")),
                ("queue", Node::leaf("List the messages that wait for a chat to be free", "botkins chats queue <chat>", chats_queue)),
                ("unqueue", Node::leaf("Take a waiting message out of the line", "botkins chats unqueue <chat> <message>", chats_unqueue)
                    .details("Name the message by its number or its id (`botkins chats queue`).")),
                ("stop", Node::leaf("Stop a chat's active turn or external task without stopping the Botkins service", "botkins chats stop <chat>", chats_stop)),
                ("stop-helper", Node::leaf("Stop one helper or background command of a turn that works", "botkins chats stop-helper <chat> [<id>]", chats_stop_helper)
                    .details("The turn goes on: only that helper or command stops. With no id, this lists the helpers and background commands of the chat's turn that work now, and which of them the chat's model can stop on its own (Claude Code and GitHub Copilot can, the others stop only with the whole turn: Ctrl-C in `botkins chat`). A helper's id is the id of the step that started it.")),
                ("send-now", Node::leaf("Send a waiting message now", "botkins chats send-now <chat> <message>", chats_send_now)
                    .details("This moves the message to the front. When the chat works, the message goes into the turn that runs, if the model takes it, and otherwise it is the next turn: a turn of the chat's model. Name the message by its number or its id (`botkins chats queue`).")),
                ("mentions", Node::leaf("List what a message in a chat can mention with @ and #", "botkins chats mentions [<chat>] [--bot <bot>]", chats_mentions)
                    .options(vec![Opt::text("bot", "bot", "For a chat not made yet: the bot it will be with")])
                    .details("Projects, wiki pages and files that the chat's bots may use, and the bots of a group chat. A file is shown by its full path.")),
                ("aside", Node::leaf("Ask a side question: the chat's model answers it, and the chat does not keep it", "botkins chats aside <chat> [<question>…] [--file <path>]", chats_aside)
                    .options(vec![Opt::text("file", "path", "Read the question from this file (\"-\" reads standard input)")])
                    .details("This starts a turn of the chat's model that reads the conversation, as /btw does on the phone. The question and the answer are not added to the chat. A long question comes from --file, or from standard input: give `-` as the question.")),
                ("sections", Node::group("Group your chats in sections, as on the Chats page", vec![
                    ("list", Node::leaf("List the sections in their order", "botkins chats sections list", chats_sections_list)),
                    ("add", Node::leaf("Add a section at the end of the list", "botkins chats sections add <name>…", chats_sections_add)),
                    ("rename", Node::leaf("Give a section another name", "botkins chats sections rename <section> <name>…", chats_sections_rename)),
                    ("delete", Node::leaf("Delete a section and keep its chats", "botkins chats sections delete <section> [--yes]", chats_sections_delete)
                        .options(vec![Opt::flag("yes", "Don't ask first")])),
                    ("order", Node::leaf("Put the sections in an order", "botkins chats sections order <section>…", chats_sections_order)
                        .details("Name the sections in the order you want. A section that you do not name keeps its place after the named ones.")),
                    ("set", Node::leaf("Put a chat in a section, or in none", "botkins chats sections set <chat> [<section>] [--none]", chats_sections_set)
                        .options(vec![Opt::flag("none", "Take the chat out of its section")])),
                ])
                    .details("A section is your own way to group chats. It changes nothing about a chat, and nobody else sees it. The phone link keeps the sections, and a paired phone shows the same ones. Deleting a section keeps its chats: they are in no section then.")),
            ])
                .details("To talk to a bot, use `botkins chat`. A chat is named by its id, or by its title: all of it, or the start of it when only one chat starts so. `botkins chats list` shows both.")),
    ]
}

const CHAT: &str = "Name the chat (its id, or its title or the start of it).";
const WORKER: &str = "Name the worker by its id, or the start of it (`botkins workers list` shows them).";

fn safe(value: Option<&Value>) -> String {
    jsv::safe(value)
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// `ago(value)` of a time that may be missing.
fn when(value: Option<&Value>) -> String {
    ago_now(jsv::or(value, &Value::Null))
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

/// The chat's name as a sentence shows it: its title, and its id.
fn named(chat: &Value) -> String {
    format!("{} ({})", js::quoted(&safe(get(chat, "title"))), show(get(chat, "id")))
}

fn state(chat: &Value) -> String {
    let group = if yes(get(chat, "topicChannel")) { ("topicChannel", "channel") } else { ("group", "group") };
    [("working", "working"), ("pinned", "pinned"), ("archived", "archived"), ("unread", "unread"), group]
        .iter()
        .filter(|(key, _)| yes(get(chat, key)))
        .map(|(_, word)| *word)
        .collect::<Vec<_>>()
        .join(", ")
}

/// The names of the bots of a group chat, a name that is gone as `gone`.
fn bot_names(chat: &Value, gone: &str) -> String {
    items(get(chat, "bots")).iter().map(|name| safe(Some(jsv::or(Some(name), &json!(gone))))).collect::<Vec<_>>().join(", ")
}

fn single_bot(chat: &Value, gone: &str) -> String {
    safe(Some(jsv::or(get(chat, "bot"), &json!(gone))))
}

/// What yolo mode gives, shown before the yes: the chat, the project and its folder, and what the mode does.
fn yolo_text(look: &Value) -> String {
    let project =
        if yes(get(look, "project")) { format!("{} ({})", js::quoted(&safe(get(look, "project"))), show(get(look, "projectId"))) } else { "none".to_owned() };
    let folder = if yes(get(look, "folder")) {
        js::quoted(&safe(get(look, "folder")))
    } else {
        format!("none{}", if yes(get(look, "project")) { ". A project with no folder takes no mode, so the chat stays in the mode default" } else { "" })
    };
    [
        "Yolo mode for this chat:".to_owned(),
        format!("  Chat: {}", named(look)),
        format!("  Project: {project}"),
        format!("  Folder: {folder}"),
        "Each request of the bot in this chat gets a yes with no question, but for one that leaves the sandbox.".to_owned(),
    ]
    .join("\n")
}

/// A chat as a few lines.
fn chat_text(chat: &Value) -> String {
    let mut lines: Vec<Option<String>> = vec![Some(format!("{}   {}", safe(get(chat, "title")), show(get(chat, "id"))))];
    lines.push(yes(get(chat, "hostName")).then(|| format!("Host: {}", safe(get(chat, "hostName")))));
    let topic = get(chat, "topicChannel").filter(|topic| yes(Some(topic)));
    let with = if topic.is_some() {
        let lead =
            |(at, name): (usize, &Value)| format!("{}{}", safe(Some(jsv::or(Some(name), &json!("a bot that is gone")))), if at == 0 { " (Lead)" } else { "" });
        items(get(chat, "bots")).iter().enumerate().map(lead).collect::<Vec<_>>().join(", ")
    } else if yes(get(chat, "group")) {
        format!("{} (a group chat)", bot_names(chat, "a bot that is gone"))
    } else {
        single_bot(chat, "a bot that is gone")
    };
    lines.push(Some(format!("With: {with}")));
    let purpose = topic.and_then(|topic| get(topic, "purpose")).filter(|purpose| yes(Some(purpose)));
    lines.push(purpose.map(|purpose| format!("Purpose: {}", safe(Some(purpose)))));
    let flags = state(chat);
    lines.push(Some(format!("Messages: {}{}", show(get(chat, "messages")), if flags.is_empty() { String::new() } else { format!("   ({flags})") })));
    lines.push(if yes(get(chat, "project")) {
        Some(format!("Project: {} ({})", safe(get(chat, "project")), show(get(chat, "mode"))))
    } else if get(chat, "mode") != Some(&json!("default")) {
        Some(format!("Mode: {}", show(get(chat, "mode"))))
    } else {
        None
    });
    for fork in items(get(chat, "forks")) {
        let active = get(fork, "id") == get(chat, "activeFork");
        lines.push(Some(format!("{}{} ({})", if active { "Active fork: " } else { "Fork: " }, show(get(fork, "name")), show(get(fork, "id")))));
    }
    lines.push(yes(get(chat, "section")).then(|| format!("Section: {}", safe(get(chat, "section")))));
    lines.push(yes(get(chat, "time")).then(|| format!("Last used: {}", when(get(chat, "time")))));
    lines.push(get(chat, "latestTurn").filter(|turn| yes(Some(turn))).map(|turn| {
        format!("Latest turn: {}{}", show(get(turn, "id")), if yes(get(turn, "status")) { format!(" ({})", safe(get(turn, "status"))) } else { String::new() })
    }));
    lines.into_iter().flatten().filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

/// The text of an argument, a file or standard input: a long text is never only a word of the command line.
fn text_from(context: &mut Context, words: &[String], what: &str, file: Option<&str>) -> Result<String> {
    if let Some(file) = file {
        if !words.is_empty() {
            return Err(usage(format!("Give the {what} as words, or with --file, not both.")));
        }
        if file == "-" {
            return read_all(context);
        }
        return read_text(file).map_err(|why| CliError::new(format!("The file {file} can't be read: {why}")));
    }
    if words.len() == 1 && words[0] == "-" {
        return read_all(context);
    }
    Ok(words.join(" "))
}

fn section_text(list: &Value) -> String {
    let sections = items(get(list, "sections"));
    if sections.is_empty() {
        return "No sections yet. Add one with `botkins chats sections add <name>`.".to_owned();
    }
    let rows: Vec<Vec<String>> = sections.iter().map(|s| vec![safe(get(s, "name")), jsv::cell(get(s, "chats")), jsv::cell(get(s, "id"))]).collect();
    let without = get(list, "without");
    format!("{}\n{} chat{} in no section.", table(&["SECTION", "CHATS", "ID"], &rows), show(without), if without == Some(&json!(1)) { " is" } else { "s are" })
}

fn chats_sections_list(context: &mut Context) -> Result<i32> {
    let list = context.call("chats.sections", [])?;
    context.print_with(&list, section_text);
    Ok(Exit::OK)
}

fn chats_sections_add(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Give the section a name."));
    }
    let section = context.call("chats.sections.add", [json!(context.args.join(" "))])?;
    context.print(&section, format!("Added the section {}.", js::quoted(&safe(get(&section, "name")))));
    Ok(Exit::OK)
}

fn chats_sections_rename(context: &mut Context) -> Result<i32> {
    let (reference, name) = match context.args.split_first() {
        Some((reference, name)) if !reference.is_empty() && !name.is_empty() => (reference.clone(), name.join(" ")),
        _ => return Err(usage("Name the section (its name or id), then give it the new name.")),
    };
    let section = context.call("chats.sections.rename", [json!(reference), json!(name)])?;
    context.print(&section, format!("The section is called {} now.", js::quoted(&safe(get(&section, "name")))));
    Ok(Exit::OK)
}

fn chats_sections_delete(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the section (its name or id).")?;
    if !confirm(context, &format!("Delete the section {}? Its chats stay, in no section.", js::quoted(&crate::shared::safe(&reference))))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("chats.sections.delete", [json!(reference)])?;
    context.print(&gone, format!("Deleted the section {}.", js::quoted(&safe(get(&gone, "name")))));
    Ok(Exit::OK)
}

fn chats_sections_order(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the sections in the order you want."));
    }
    let list = context.call("chats.sections.order", [json!(context.args)])?;
    context.print_with(&list, |list| {
        items(Some(list)).iter().enumerate().map(|(index, section)| format!("{}. {}", index + 1, safe(get(section, "name")))).collect::<Vec<_>>().join("\n")
    });
    Ok(Exit::OK)
}

fn chats_sections_set(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().filter(|reference| !reference.is_empty()).cloned();
    let Some(reference) = reference else { return Err(usage(CHAT)) };
    let to = context.args.get(1).cloned();
    if context.args.len() > 2 || to.is_none() != context.flag("none") {
        return Err(usage("Name one section, or give --none."));
    }
    let target = if context.flag("none") { Value::Null } else { json!(to) };
    let done = context.call("chats.sections.set", [json!(reference), target])?;
    let text = if yes(get(&done, "section")) {
        format!("Put {} in the section {}.", named(&done), js::quoted(&safe(get(&done, "section"))))
    } else {
        format!("{} is in no section.", named(&done))
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn worker_state(child: &Value) -> String {
    let status = get(child, "status");
    match status.and_then(Value::as_str) {
        Some("running") => "working".to_owned(),
        Some("waiting") => "waiting on you".to_owned(),
        Some("review") => "waiting for review".to_owned(),
        Some("queued") => "queued".to_owned(),
        Some("held") => "waiting for a task".to_owned(),
        Some("done") => "finished".to_owned(),
        Some("failed") => "failed".to_owned(),
        Some("stopped") => "stopped".to_owned(),
        _ => jsv::cell(status),
    }
}

/// How long a worker worked: seconds, minutes or hours. Nothing for a task its bot hasn't begun.
fn elapsed(child: &Value) -> String {
    let parked = matches!(get(child, "status").and_then(Value::as_str), Some("waiting" | "review" | "queued" | "held"));
    if parked && jsv::number(get(child, "finished")) <= jsv::number(get(child, "started")) {
        return "-".to_owned();
    }
    let finished = match get(child, "finished") {
        None | Some(Value::Null) => bk_base::now_ms() as f64,
        finished => jsv::number(finished),
    };
    let raw = js::round((finished - jsv::number(get(child, "started"))) / 1000.0);
    let seconds = if raw.is_nan() { raw } else { raw.max(0.0) };
    if seconds < 60.0 {
        format!("{}s", js::number(seconds))
    } else if seconds < 3600.0 {
        format!("{}m {}s", js::number((seconds / 60.0).floor()), js::number(seconds % 60.0))
    } else {
        format!("{}h {}m", js::number((seconds / 3600.0).floor()), js::number(((seconds % 3600.0) / 60.0).floor()))
    }
}

/// One worker in full, as a few lines and then its steps and its result.
fn worker_text(child: &Value) -> String {
    let mut lines: Vec<Option<String>> = vec![
        Some(format!("{}   {}", safe(get(child, "label")), show(get(child, "id")))),
        Some(format!(
            "Kind: {}{}",
            show(get(child, "kind")),
            if yes(get(child, "host")) { format!(" on {}", safe(get(child, "host"))) } else { String::new() }
        )),
        Some(format!("Status: {} ({})", worker_state(child), elapsed(child))),
    ];
    lines.push(yes(get(child, "model")).then(|| format!("Model: {}", safe(get(child, "model")))));
    lines.push(Some(format!("Chat: {}", show(get(child, "chatId")))));
    lines.push(yes(get(child, "detail")).then(|| format!("Detail: {}", safe(get(child, "detail")))));
    let thread = get(child, "threadId").and_then(Value::as_str).filter(|_| yes(get(child, "delegated")));
    if thread.is_some() {
        lines.push(Some(format!("Thread: {}", safe(get(child, "threadId")))));
        for id in items(get(child, "requests")) {
            lines.push(Some(format!("Pending request {}  (botkins chats pending --chat {})", safe(Some(id)), safe(get(child, "chatId")))));
        }
        lines.push(yes(get(child, "title")).then(|| format!("Title: {}", safe(get(child, "title")))));
        for message in items(get(child, "messages")) {
            let speaker = if get(message, "role").and_then(Value::as_str) == Some("assistant") {
                safe(get(child, "label"))
            } else if yes(get(message, "fromPerson")) {
                safe(Some(jsv::or(get(message, "by"), &json!("You"))))
            } else {
                "Parent".to_owned()
            };
            lines.push(Some(format!("\n{speaker}  {}\n{}", safe(get(message, "jobId")), safe(get(message, "text")))));
        }
    } else {
        lines.push(yes(get(child, "prompt")).then(|| format!("\nTask:\n{}", safe(get(child, "prompt")))));
    }
    lines.push(jsv::filled(get(child, "log")).then(|| {
        format!(
            "\nSteps:\n{}",
            items(get(child, "log"))
                .iter()
                .map(|step| format!("  {}  {}", safe(Some(jsv::or(get(step, "status"), &json!("")))), safe(get(step, "label"))))
                .collect::<Vec<_>>()
                .join("\n")
        )
    }));
    if thread.is_none() {
        lines.push(yes(get(child, "result")).then(|| format!("\nResult:\n{}", safe(get(child, "result")))));
    }
    lines.into_iter().flatten().collect::<Vec<_>>().join("\n")
}

fn workers_list(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("Give no words. Use --chat to see one chat's workers."));
    }
    let list = context.call("workers.list", [context.opt("chat").map_or(Value::Null, |chat| json!(chat))])?;
    context.print_with(&list, |list| {
        let children = items(Some(list));
        if children.is_empty() {
            return "Nothing worked in the background lately.".to_owned();
        }
        let rows: Vec<Vec<String>> = children
            .iter()
            .map(|child| {
                let latest = field(get(child, "latest"), "label");
                // What it waits for says more than the last step it took.
                let detail = get(child, "detail").filter(|_| matches!(get(child, "status").and_then(Value::as_str), Some("waiting" | "queued" | "held")));
                let latest = [detail, get(child, "now"), latest].into_iter().flatten().find(|said| !said.is_null());
                vec![
                    jsv::cell(get(child, "id")),
                    jsv::cell(get(child, "kind")),
                    worker_state(child),
                    elapsed(child),
                    if yes(get(child, "delegated")) {
                        format!("{} · {} ({})", safe(get(child, "label")), safe(get(child, "title")), safe(get(child, "threadId")))
                    } else {
                        safe(get(child, "label"))
                    },
                    safe(Some(jsv::or(latest, jsv::or(get(child, "intent"), &json!(""))))),
                ]
            })
            .collect();
        table(&["ID", "KIND", "STATUS", "TIME", "LABEL", "LATEST"], &rows)
    });
    Ok(Exit::OK)
}

fn workers_show(context: &mut Context) -> Result<i32> {
    let id = one(context, WORKER)?;
    let child = context.call("workers.show", [json!(id)])?;
    context.print_with(&child, worker_text);
    Ok(Exit::OK)
}

fn workers_message(context: &mut Context) -> Result<i32> {
    let words = js::trim(&context.args.iter().skip(1).cloned().collect::<Vec<_>>().join(" ")).to_owned();
    if words.is_empty() {
        return Err(usage(format!("{WORKER} Then give the message.")));
    }
    let done = context.call("workers.message", [json!(context.args[0]), json!(words)])?;
    let verb = match get(&done, "delivery").and_then(Value::as_str) {
        Some("steer") => "Steered ",
        Some("queue") => "Queued for ",
        _ => "Continued ",
    };
    let id = get(&done, "job_id").or_else(|| get(&done, "id"));
    let thread = get(&done, "thread_id").map(|value| format!(" Thread: {}", safe(Some(value)))).unwrap_or_default();
    context.print(&done, format!("{verb}{} ({}).{thread}", safe(get(&done, "label")), safe(id)));
    Ok(Exit::OK)
}

fn workers_stop(context: &mut Context) -> Result<i32> {
    let id = one(context, WORKER)?;
    let done = context.call("workers.stop", [json!(id)])?;
    let text = format!(
        "{}{} ({}).",
        if yes(get(&done, "stopRequested")) { "Requested stop for " } else { "Stopped " },
        safe(get(&done, "label")),
        show(get(&done, "id"))
    );
    context.print(&done, text);
    Ok(Exit::OK)
}

fn chat_row(chat: &Value, host: bool) -> Vec<String> {
    let with = if yes(get(chat, "group")) { bot_names(chat, "?") } else { single_bot(chat, "?") };
    let mut row = vec![safe(get(chat, "title"))];
    if host {
        row.push(safe(Some(jsv::or(get(chat, "hostName"), &json!("")))));
    }
    row.extend([with, state(chat), safe(Some(jsv::or(get(chat, "section"), &json!("")))), jsv::cell(get(chat, "id"))]);
    row
}

fn chats_list(context: &mut Context) -> Result<i32> {
    let mut query = Map::new();
    if let Some(bot) = context.opt("bot") {
        query.insert("bot".to_owned(), json!(bot));
    }
    let list = context.call("chats.list", [Value::Object(query)])?;
    context.print_with(&list, |list| {
        let chats = items(Some(list));
        if chats.is_empty() {
            return "There are no chats.".to_owned();
        }
        let host = chats.iter().any(|chat| yes(get(chat, "hostName")));
        let rows: Vec<Vec<String>> = chats.iter().map(|chat| chat_row(chat, host)).collect();
        if host { table(&["TITLE", "HOST", "WITH", "STATE", "SECTION", "ID"], &rows) } else { table(&["TITLE", "WITH", "STATE", "SECTION", "ID"], &rows) }
    });
    Ok(Exit::OK)
}

/// `Number(text)` when it is a whole number from 1 to `most`.
fn whole(text: &str, most: f64) -> Option<f64> {
    let n = js::parse_number(text);
    (n.is_finite() && n.fract() == 0.0 && (1.0..=most).contains(&n)).then_some(n)
}

fn chats_search(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Give some words to search for."));
    }
    let limit = match context.opt("limit") {
        None => None,
        Some(text) => Some(whole(text, 30.0).ok_or_else(|| usage("--limit is a number from 1 to 30."))?),
    };
    let mut query = Map::new();
    for name in ["bot", "chat", "since", "before", "role"] {
        if let Some(value) = context.opt(name) {
            query.insert(name.to_owned(), json!(value));
        }
    }
    if let Some(limit) = limit {
        query.insert("limit".to_owned(), json::number(limit));
    }
    let found = context.call("chats.search", [json!(context.args.join(" ")), Value::Object(query)])?;
    context.print_with(&found, |found| {
        let results = items(get(found, "results"));
        if results.is_empty() {
            return "No messages match.".to_owned();
        }
        let hits = results
            .iter()
            .map(|hit| {
                let time = match get(hit, "time") {
                    Some(time) if yes(Some(time)) => {
                        let parsed = time.as_str().and_then(bk_base::time::parse);
                        format!(", {}", parsed.map_or_else(|| "never".to_owned(), |ms| ago_now(&json!(ms))))
                    }
                    _ => String::new(),
                };
                format!(
                    "{}  ({} #{}, {}{time})\n  {}",
                    safe(get(hit, "title")),
                    show(get(hit, "chatId")),
                    show(get(hit, "index")),
                    show(get(hit, "role")),
                    safe(get(hit, "snippet"))
                )
            })
            .collect::<Vec<_>>()
            .join("\n\n");
        let (matches, chats) = (get(found, "matches"), get(found, "chats"));
        format!(
            "{hits}\n\n{} matching message{} in {} chat{}.",
            show(matches),
            if matches == Some(&json!(1)) { "" } else { "s" },
            show(chats),
            if chats == Some(&json!(1)) { "" } else { "s" }
        )
    });
    Ok(Exit::OK)
}

fn chats_pending(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("Use --chat <id> to see one chat's pending requests."));
    }
    let mut pending = context.call("interactions.list", [])?;
    if let Some(chat) = context.opt("chat") {
        let rows = pending.as_array_mut().ok_or_else(|| CliError::new("The service did not return a list of requests."))?;
        rows.retain(|entry| get(entry, "chatId").and_then(Value::as_str) == Some(chat));
    }
    context.print_with(&pending, |pending| {
        let rows = items(Some(pending))
            .iter()
            .map(|entry| {
                let kind = if yes(get(entry, "appOnly")) { "open app".to_owned() } else { safe(get(entry, "kind")) };
                vec![safe(get(entry, "id")), safe(get(entry, "chatId")), worker_label(entry).unwrap_or_default(), kind, safe(get(entry, "title"))]
            })
            .collect::<Vec<_>>();
        if rows.is_empty() {
            return "No pending requests.".to_owned();
        }
        table(&["REQUEST", "CHAT", "WORKER", "KIND", "TITLE"], &rows)
    });
    Ok(Exit::OK)
}

fn chats_answer(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the request id from botkins chats pending.")?;
    let pending = context.call("interactions.list", [])?;
    let mut matches = items(Some(&pending)).iter().filter(|entry| get(entry, "id").and_then(Value::as_str) == Some(id.as_str()));
    let Some(request) = matches.next().filter(|entry| get(entry, "kind").and_then(Value::as_str) == Some("question") && !id.is_empty()) else {
        return Err(usage("No pending question has that request id. Use botkins chats pending."));
    };
    if matches.next().is_some() {
        return Err(usage("More than one request has this id. Open Botkins to respond."));
    }
    let answer = question_answer(context, request)?;
    let result = context.call("chat.respond", [json!(id), answer])?;
    context.print(&result, "Answer sent.");
    Ok(Exit::OK)
}

fn chats_approve(context: &mut Context) -> Result<i32> {
    let target = one(context, "Give the chat id, node-job id or request id.")?;
    // A pending list that can't be had is no reason to stop: the chat itself can say.
    let pending = context.call("interactions.list", []).ok();
    let matches = |entry: &&Value| {
        let text = |key: &str| get(entry, key).and_then(Value::as_str);
        text("id") == Some(target.as_str())
            || text("chatId") == Some(target.as_str())
            || (yes(get(entry, "nodeJob")) && text("chatId") == Some(format!("node-job-{target}").as_str()))
    };
    let listed = pending.as_ref().and_then(Value::as_array);
    // A chat can have simultaneous cards from several workers. Never choose
    // a sibling by position, including when a noninteractive caller denies.
    let mut candidates = items(pending.as_ref()).iter().filter(matches);
    let mut request = candidates.next().cloned();
    if candidates.next().is_some() {
        return Err(usage("Several requests match. Use the exact request id from botkins chats pending."));
    }
    if request.is_none() && !target.starts_with("node-job-") {
        match context.call("chat.read", [json!(target)]) {
            Ok(view) => request = get(&view, "request").cloned(),
            Err(error) if listed.is_none() => return Err(error),
            Err(_) => {}
        }
    }
    let request = match request {
        Some(request) if get(&request, "kind") == Some(&json!("permission")) => request,
        _ => return Err(usage(format!("There is no pending approval for {}.", crate::shared::safe(&target)))),
    };
    let action = approval_action(context, &request)?;
    let mut args = vec![get(&request, "id").cloned().unwrap_or(Value::Null), json!({ "action": action })];
    if action != "deny" {
        let mut mark = Map::new();
        mark.insert("agreed".to_owned(), json!(true));
        if yes(get(&request, "review")) {
            mark.insert("reviewed".to_owned(), json!(true));
        }
        args.push(Value::Object(mark));
    }
    let result = context.call_with("chat.respond", args)?;
    context.print(&result, "Decision recorded.");
    Ok(Exit::OK)
}

fn chats_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.get", [json!(reference)])?;
    context.print_with(&chat, chat_text);
    Ok(Exit::OK)
}

fn chats_goal(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned().unwrap_or_default();
    let action = context.args.get(1).cloned().unwrap_or_else(|| "show".to_owned());
    let more = context.args.len() > 2;
    let objective = action == "start" || action == "edit";
    let links: Vec<String> = context.options.many("link").iter().map(|link| (*link).to_owned()).collect();
    let (title, description) = (context.opt("title").map(str::to_owned), context.opt("description").map(str::to_owned));
    if reference.is_empty() || more || (!objective && !["show", "pause", "resume", "stop"].contains(&action.as_str())) {
        return Err(usage(format!("{CHAT} Choose show, start, edit, pause, resume or stop.")));
    }
    if objective && title.as_deref().is_none_or(|title| js::trim(title).is_empty()) {
        return Err(usage("Give the goal a title with --title."));
    }
    if !objective && (title.is_some() || description.is_some() || !links.is_empty()) {
        return Err(usage("Only start and edit take --title, --description or --link."));
    }
    if context.flag("yes") && action != "stop" {
        return Err(usage("Only stop takes --yes."));
    }
    if action != "show" && (context.env.get_nonempty("BOTKINS_BOT_ID").is_some() || context.env.get_nonempty("BOTKINS_ROUTINE").is_some()) {
        return Err(CliError::new("Only a person can change a chat goal."));
    }
    let chat = context.call("chats.goalLook", [json!(reference)])?;
    let goal = get(&chat, "chatGoal").filter(|goal| yes(Some(goal))).cloned();
    if action == "show" {
        context.print_with(&chat, |chat| match &goal {
            Some(goal) => {
                let mut lines = vec![format!("{} ({})", safe(get(goal, "title")), safe(get(goal, "status"))), safe(get(goal, "description"))];
                lines.extend(items(get(goal, "links")).iter().map(|link| safe(Some(link))));
                if yes(get(goal, "reason")) {
                    lines.push(safe(get(goal, "reason")));
                }
                lines.into_iter().filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
            }
            None if yes(get(chat, "canGoal")) => "This chat has no goal.".to_owned(),
            None => "This chat doesn't support goals.".to_owned(),
        });
        return Ok(Exit::OK);
    }
    if !yes(get(&chat, "canGoal")) {
        return Err(CliError::new("This chat doesn't support goals."));
    }
    if action == "stop" {
        let Some(goal) = &goal else { return Err(CliError::new("This chat has no goal.")) };
        if !confirm(context, &format!("Stop and clear the goal {} in {}?", js::quoted(&safe(get(goal, "title"))), named(&chat)))? {
            return Ok(Exit::FAILED);
        }
    }
    let mut change = Map::new();
    change.insert("action".to_owned(), json!(action));
    if let Some(revision) = goal.as_ref().and_then(|goal| get(goal, "revision")) {
        change.insert("expected".to_owned(), revision.clone());
    }
    if objective {
        change.insert("title".to_owned(), json!(title));
        change.insert("description".to_owned(), json!(description.unwrap_or_default()));
        change.insert("links".to_owned(), json!(links));
    }
    let args = vec![
        get(&chat, "id").cloned().unwrap_or(Value::Null),
        get(&chat, "hostId").cloned().unwrap_or(Value::Null),
        Value::Object(change),
        json!({ "agreed": action == "stop" }),
    ];
    let done = context.call_with("chats.goal", args)?;
    context.print(&done, format!("Goal change accepted for {}.", named(&chat)));
    Ok(Exit::OK)
}

fn chats_messages(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let last = match context.opt("last") {
        None => None,
        Some(text) => Some(whole(text, 100.0).ok_or_else(|| usage("--last is a whole number from 1 to 100."))?),
    };
    let mut options = Map::new();
    if let Some(last) = last {
        options.insert("last".to_owned(), json::number(last));
    }
    if let Some(role) = context.opt("role") {
        options.insert("role".to_owned(), json!(role));
    }
    let view = context.call("chats.messages", [json!(reference), Value::Object(options)])?;
    context.print_with(&view, |view| {
        let messages = items(get(view, "messages"));
        if messages.is_empty() {
            return "No messages.".to_owned();
        }
        messages
            .iter()
            .map(|message| {
                let from = get(message, "from").filter(|from| yes(Some(from)));
                let who = match from {
                    Some(from) => {
                        let name = get(from, "name").filter(|name| yes(Some(name))).cloned().unwrap_or_else(|| json!("Agent"));
                        format!("{}{}", safe(Some(&name)), if get(from, "kind") == Some(&json!("bot")) { " (bot)" } else { " (external agent)" })
                    }
                    None => show(get(message, "role")),
                };
                let text = collapse(&show(get(message, "text")));
                format!("[{}] {who}: {}", show(get(message, "index")), crate::shared::safe(js::head(&text, 300)))
            })
            .collect::<Vec<_>>()
            .join("\n")
    });
    Ok(Exit::OK)
}

fn chats_export(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let format = context.opt("format").map(str::to_owned);
    if format.as_deref().is_some_and(|format| !["md", "txt", "csv"].contains(&format)) {
        return Err(usage("--format is md, txt or csv."));
    }
    let fork = context.opt("fork").map(str::to_owned);
    if fork.as_deref().is_some_and(|fork| js::trim(fork).is_empty()) {
        return Err(usage("--fork names a fork by its id or its name."));
    }
    let mut request = Map::new();
    request.insert("format".to_owned(), json!(format.unwrap_or_else(|| "md".to_owned())));
    if let Some(fork) = fork {
        request.insert("fork".to_owned(), json!(fork));
    }
    if context.flag("include-tools") {
        request.insert("includeTools".to_owned(), json!(true));
    }
    let file = context.call("chats.export", [json!(reference), Value::Object(request)])?;
    let text = match get(&file, "text") {
        Some(Value::String(text)) => text.clone(),
        other => show(other),
    };
    let transcript = match get(&file, "transcript").filter(|transcript| !transcript.is_null()) {
        Some(transcript) => transcript.clone(),
        None => {
            let mut fallback = Map::new();
            for (key, value) in [("title", get(&file, "name")), ("count", Some(&json!(0))), ("format", get(&file, "format")), ("text", get(&file, "text"))] {
                if let Some(value) = value {
                    fallback.insert(key.to_owned(), value.clone());
                }
            }
            Value::Object(fallback)
        }
    };
    let Some(path) = context.opt("output").map(str::to_owned) else {
        if context.json {
            context.print(&transcript, "");
        } else {
            context.stdout.write(&text);
        }
        return Ok(Exit::OK);
    };
    if std::path::Path::new(&path).exists() && !confirm(context, &format!("Replace {path}?"))? {
        return Ok(Exit::FAILED);
    }
    write_private(&path, text.as_bytes())
        .map_err(|error| CliError::new(format!("The file {path} cannot be written: {}", crate::shared::node_error(&error, "open", Some(&path)))))?;
    let mut done = Map::new();
    for (key, value) in [
        ("name", get(&file, "name").cloned()),
        ("format", get(&file, "format").cloned()),
        ("saved", Some(json!(path))),
        ("bytes", Some(json!(text.len()))),
        ("messages", get(&transcript, "count").cloned()),
    ] {
        if let Some(value) = value {
            done.insert(key.to_owned(), value);
        }
    }
    let shown = format!(
        "Saved {} message{} of {} to {}.",
        show(done.get("messages")),
        if done.get("messages") == Some(&json!(1)) { "" } else { "s" },
        js::quoted(&safe(get(&transcript, "title"))),
        crate::shared::safe(&path)
    );
    if context.json {
        done.insert("transcript".to_owned(), transcript);
    }
    context.print(&Value::Object(done), shown);
    Ok(Exit::OK)
}

/// A file only its owner reads, as `writeFileSync(path, text, { mode: 0o600 })` makes it.
fn write_private(path: &str, bytes: &[u8]) -> std::io::Result<()> {
    use std::{io::Write, os::unix::fs::OpenOptionsExt};
    let mut file = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.write_all(bytes)
}

fn title_now(chat: &Value) -> String {
    format!("The chat is called {} now.", js::quoted(&safe(get(chat, "title"))))
}

fn chats_rename(context: &mut Context) -> Result<i32> {
    let (reference, title) = match context.args.split_first() {
        Some((reference, title)) if !reference.is_empty() && !title.is_empty() => (reference.clone(), title.join(" ")),
        _ => return Err(usage(format!("{CHAT} Then give the new title."))),
    };
    let chat = context.call("chats.rename", [json!(reference), json!(title)])?;
    context.print(&chat, title_now(&chat));
    Ok(Exit::OK)
}

fn chats_regenerate_title(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.regenerateTitle", [json!(reference)])?;
    context.print(&chat, title_now(&chat));
    Ok(Exit::OK)
}

fn chats_delete(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.get", [json!(reference)])?;
    if !confirm(context, &format!("Delete the chat {} with its {} messages? This cannot be undone.", named(&chat), show(get(&chat, "messages"))))? {
        return Ok(Exit::FAILED);
    }
    // By the id that was shown, so that a title that matches another chat later is not the one that goes.
    let gone = context.call("chats.delete", [get(&chat, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Deleted the chat {}.", js::quoted(&safe(get(&gone, "title")))));
    Ok(Exit::OK)
}

/// A whole number in the words of a command, as `Number(text)` after a `/^\d+$/` check.
fn digits(text: &str) -> Option<Value> {
    (!text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())).then(|| json::number(js::parse_number(text)))
}

fn chats_react(context: &mut Context) -> Result<i32> {
    let at = if context.args.len() == 3 { digits(&context.args[1]) } else { None };
    let Some(at) = at else { return Err(usage("Give the chat, zero-based message index and one emoji.")) };
    let result = context.call("chats.react", [json!(context.args[0]), at, json!(context.args[2])])?;
    context.print(&result, format!("Reacted {}", show(get(&result, "emoji"))));
    Ok(Exit::OK)
}

fn chats_card(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 || !["dispatch", "dismiss"].contains(&context.args[2].as_str()) {
        return Err(usage("Give the chat, card id or zero-based message index, and dispatch or dismiss."));
    }
    let target = digits(&context.args[1]).unwrap_or_else(|| json!(context.args[1]));
    let result = context.call("chats.card", [json!(context.args[0]), target, json!(context.args[2])])?;
    let text = if get(&result, "state") == Some(&json!("dispatched")) {
        let bot = get(&result, "botName").filter(|name| yes(Some(name))).map_or_else(|| "bot".to_owned(), |name| show(Some(name)));
        format!("Dispatched to {bot} ({})", show(get(&result, "chatId")))
    } else {
        "Card dismissed.".to_owned()
    };
    context.print(&result, text);
    Ok(Exit::OK)
}

fn chats_fork(context: &mut Context) -> Result<i32> {
    let at = match context.opt("at") {
        None => Value::Null,
        Some(text) => digits(text).ok_or_else(|| usage("--at is a message's number, from 0."))?,
    };
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.fork", [json!(reference), at])?;
    context.print(&chat, format!("Made the chat {} from message {} of {}.", named(&chat), show(get(&chat, "at")), safe(get(&chat, "from"))));
    Ok(Exit::OK)
}

fn chats_reset(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.reset", [json!(reference)])?;
    context.print(&chat, format!("Reset Main chat context ({}).", show(get(&chat, "id"))));
    Ok(Exit::OK)
}

fn chats_switch_fork(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give a Main chat and a fork id."));
    }
    let chat = context.call("chats.switchFork", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&chat, format!("Switched Main chat to fork {}.", show(get(&chat, "activeFork"))));
    Ok(Exit::OK)
}

fn chats_compact(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.compact", [json!(reference)])?;
    context.print(&chat, format!("Started a turn that compacts {}.", named(&chat)));
    Ok(Exit::OK)
}

fn chats_flags(context: &mut Context) -> Result<i32> {
    let mut patch = Map::new();
    for (key, yes_option, no_option) in [("pinned", "pin", "unpin"), ("archived", "archive", "unarchive"), ("unread", "unread", "read")] {
        let (on, off) = (context.flag(yes_option), context.flag(no_option));
        if on && off {
            return Err(usage(format!("Give --{yes_option} or --{no_option}, not both.")));
        }
        if on {
            patch.insert(key.to_owned(), json!(true));
        }
        if off {
            patch.insert(key.to_owned(), json!(false));
        }
    }
    if patch.is_empty() {
        return Err(usage("Say what to set: --pin, --unpin, --archive, --unarchive, --read or --unread."));
    }
    let reference = one(context, CHAT)?;
    let chat = context.call("chats.flags", [json!(reference), Value::Object(patch)])?;
    let flags = state(&chat);
    context.print(&chat, format!("{}: {}.", named(&chat), if flags.is_empty() { "no flags" } else { flags.as_str() }));
    Ok(Exit::OK)
}

fn chats_read(context: &mut Context) -> Result<i32> {
    let bot = context.opt("bot").map(str::to_owned);
    let all = context.flag("all");
    if usize::from(!context.args.is_empty()) + usize::from(bot.is_some()) + usize::from(all) != 1 {
        return Err(usage("Give one or more chats, --bot <bot>, or --all."));
    }
    let mut options = Map::new();
    if let Some(bot) = bot {
        options.insert("bot".to_owned(), json!(bot));
    }
    if all {
        options.insert("all".to_owned(), json!(true));
    }
    let done = context.call("chats.read", [json!(context.args), Value::Object(options)])?;
    let count = get(&done, "count");
    let text = if count == Some(&json!(0)) {
        "No unread chats.".to_owned()
    } else {
        format!("Marked {} chat{} as read.", show(count), if count == Some(&json!(1)) { "" } else { "s" })
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn chats_project(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned().unwrap_or_default();
    let to = context.args.get(1).cloned();
    let (none, mode, folder) = (context.flag("none"), context.opt("mode").map(str::to_owned), context.opt("folder").map(str::to_owned));
    if reference.is_empty() {
        return Err(usage(CHAT));
    }
    if context.args.len() > 2 || (to.is_some() && none) {
        return Err(usage("Name one project, or give --none."));
    }
    if to.is_none() && !none && mode.is_none() && folder.is_none() {
        return Err(usage("Name a project, or give --none or --mode."));
    }
    if mode.as_deref().is_some_and(|mode| !["default", "plan", "yolo"].contains(&mode)) {
        return Err(usage("A mode is default, plan or yolo."));
    }
    let chat = context.call("chats.get", [json!(reference)])?;
    let chat_id = get(&chat, "id").cloned().unwrap_or(Value::Null);
    let folder_given = folder.as_deref().filter(|folder| !folder.is_empty());
    let mut asked = Map::new();
    if let Some(folder) = folder_given {
        asked.insert("folder".to_owned(), json!(folder));
    }
    if let Some(to) = &to {
        asked.insert("project".to_owned(), json!(to));
    }
    if none {
        asked.insert("none".to_owned(), json!(true));
    }
    if let Some(mode) = &mode {
        asked.insert("mode".to_owned(), json!(mode));
    }
    // The mode that results decides (a chat in yolo that moves to another project stays in yolo).
    let look = context.call("chats.projectLook", [chat_id.clone(), Value::Object(asked)])?;
    let mut agreed = false;
    if get(&look, "mode") == Some(&json!("yolo")) {
        context.err(&yolo_text(&look));
        if !confirm(context, "Give this chat the mode yolo?")? {
            return Ok(Exit::FAILED);
        }
        agreed = true;
    }
    // By the ids that were shown, so that a name that matches another project later is not the one that is used.
    let mut change = Map::new();
    if none {
        change.insert("none".to_owned(), json!(true));
    } else if to.is_some() {
        change.insert("project".to_owned(), get(&look, "projectId").cloned().unwrap_or(Value::Null));
    }
    if let Some(folder) = folder_given {
        change.insert("folder".to_owned(), json!(folder));
    }
    if let Some(mode) = &mode {
        change.insert("mode".to_owned(), json!(mode));
    }
    if agreed {
        change.insert("agreed".to_owned(), json!(true));
    }
    let done = context.call("chats.project", [chat_id, Value::Object(change)])?;
    let text = if yes(get(&done, "project")) {
        format!("{} is in the project {} ({}).", named(&done), js::quoted(&safe(get(&done, "project"))), show(get(&done, "mode")))
    } else {
        format!("{} is in no project ({}).", named(&done), show(get(&done, "mode")))
    };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn chats_channel_create(context: &mut Context) -> Result<i32> {
    let (title, bots) = context.args.split_first().map(|(title, bots)| (title.clone(), bots.to_vec())).unwrap_or_default();
    if bots.is_empty() || bots.len() > 6 {
        return Err(usage("Give the channel a title, then name 1 to 6 bots, Lead first."));
    }
    let purpose = context.opt("purpose").unwrap_or_default().to_owned();
    let chat = context.call("chats.channel.create", [json!(bots), json!(title), json!(purpose)])?;
    context.print(&chat, chat_text(&chat));
    Ok(Exit::OK)
}

fn chats_channel_edit(context: &mut Context) -> Result<i32> {
    let (chat, bots) = context.args.split_first().map(|(chat, bots)| (chat.clone(), bots.to_vec())).unwrap_or_default();
    let (title, purpose) = (context.opt("title").map(str::to_owned), context.opt("purpose").map(str::to_owned));
    if chat.is_empty() || bots.len() > 6 || (bots.is_empty() && title.is_none() && purpose.is_none()) {
        return Err(usage("Name a channel, then give --title, --purpose or 1 to 6 bots, Lead first."));
    }
    let found = context.call("chats.get", [json!(chat)])?;
    if !yes(get(&found, "topicChannel")) {
        return Err(CliError::new("Choose a topic channel."));
    }
    let team = bots.iter().map(|name| safe(Some(&json!(name)))).collect::<Vec<_>>().join(", ");
    if !bots.is_empty() && !confirm(context, &format!("Replace the team in {} with {team}? Bots left out will leave the channel.", named(&found)))? {
        return Ok(Exit::FAILED);
    }
    let mut edits = Map::new();
    if let Some(title) = title {
        edits.insert("title".to_owned(), json!(title));
    }
    if let Some(purpose) = purpose {
        edits.insert("purpose".to_owned(), json!(purpose));
    }
    if !bots.is_empty() {
        edits.insert("bots".to_owned(), json!(bots));
        edits.insert("agreed".to_owned(), json!(true));
    }
    let done = context.call("chats.channel.edit", [get(&found, "id").cloned().unwrap_or(Value::Null), Value::Object(edits)])?;
    context.print(&done, chat_text(&done));
    Ok(Exit::OK)
}

fn chats_channel_work(context: &mut Context) -> Result<i32> {
    let (reference, action) = (context.args.first().cloned().unwrap_or_default(), context.args.get(1).cloned().unwrap_or_default());
    if reference.is_empty() || action.is_empty() {
        return Err(usage("Name a channel, then what to do. See `botkins help chats channel work`."));
    }
    // The third word means what the action says it does, so it goes under each name the call may read.
    let mut input = Map::new();
    if let Some(value) = context.args.get(2) {
        for key in ["goal", "bot", "version", "repository", "thread"] {
            input.insert(key.to_owned(), json!(value));
        }
    }
    for key in ["text", "base"] {
        if let Some(words) = context.opt(key) {
            input.insert(key.to_owned(), json!(words));
        }
    }
    for key in ["done", "accept"] {
        if context.flag(key) {
            input.insert(key.to_owned(), json!(true));
        }
    }
    let answer = context.call("chats.channel.work", [json!(reference), json!(action), Value::Object(input)])?;
    let shown = js::stringify_indented(&answer, 2);
    context.print(&answer, shown);
    Ok(Exit::OK)
}

fn chats_group(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 || context.args.len() > 6 {
        return Err(usage("Name 2 to 6 bots."));
    }
    let mut args = vec![json!(context.args)];
    if let Some(title) = context.opt("title") {
        args.push(json!(title));
    }
    let chat = context.call_with("chats.group", args)?;
    context.print(&chat, format!("Made the group chat {}.", named(&chat)));
    Ok(Exit::OK)
}

fn chats_retry(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let done = context.call("chats.retry", [json!(reference)])?;
    context.print(&done, format!("Sent the message of {} again.", named(&done)));
    Ok(Exit::OK)
}

fn chats_queue(context: &mut Context) -> Result<i32> {
    let reference = one(context, CHAT)?;
    let list = context.call("chats.queue", [json!(reference)])?;
    context.print_with(&list, |list| {
        let waiting = items(Some(list));
        if waiting.is_empty() {
            return "No message waits in this chat.".to_owned();
        }
        let rows: Vec<Vec<String>> = waiting
            .iter()
            .map(|item| {
                vec![jsv::cell(get(item, "position")), crate::shared::safe(js::head(&collapse(&show(get(item, "text"))), 70)), jsv::cell(get(item, "id"))]
            })
            .collect();
        table(&["#", "MESSAGE", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn chats_unqueue(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage(format!("{CHAT} Then name the message by its number or id.")));
    }
    let done = context.call("chats.unqueue", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&done, format!("Took the message out of the line of {}.", named(&done)));
    Ok(Exit::OK)
}

fn chats_stop(context: &mut Context) -> Result<i32> {
    let Some(reference) = context.args.first().filter(|reference| !reference.is_empty()).cloned() else { return Err(usage(CHAT)) };
    if context.args.len() > 1 {
        return Err(usage("`botkins chats stop` takes one chat id or title."));
    }
    let done = context.call("chats.stop", [json!(reference)])?;
    let text =
        if yes(get(&done, "stopped")) { format!("Stopped {}.", safe(get(&done, "title"))) } else { format!("{} is not running.", safe(get(&done, "title"))) };
    context.print(&done, text);
    Ok(Exit::OK)
}

fn chats_stop_helper(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().filter(|reference| !reference.is_empty()).cloned();
    let Some(reference) = reference.filter(|_| context.args.len() <= 2) else {
        return Err(usage(format!("{CHAT} Then name the helper or command by its id, or leave it out to list them.")));
    };
    let Some(id) = context.args.get(1).cloned() else {
        let list = context.call("chats.helpers", [json!(reference)])?;
        context.print_with(&list, |list| {
            let helpers = items(Some(list));
            if helpers.is_empty() {
                return "No helper or background command works in this chat.".to_owned();
            }
            let rows: Vec<Vec<String>> = helpers
                .iter()
                .map(|item| {
                    vec![
                        jsv::cell(get(item, "id")),
                        jsv::cell(get(item, "kind")),
                        (if yes(get(item, "stoppable")) { "yes" } else { "no" }).to_owned(),
                        safe(get(item, "name")),
                    ]
                })
                .collect();
            table(&["ID", "KIND", "STOPPABLE", "NAME"], &rows)
        });
        return Ok(Exit::OK);
    };
    let done = context.call("chats.stopHelper", [json!(reference), json!(id)])?;
    let item = show(get(&done, "item"));
    context.print(&done, format!("Stopped {} in {}.", crate::shared::safe(js::head(&item, 80)), named(&done)));
    Ok(Exit::OK)
}

fn chats_send_now(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage(format!("{CHAT} Then name the message by its number or id.")));
    }
    let done = context.call("chats.sendNow", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&done, format!("Sent the message of {} now.", named(&done)));
    Ok(Exit::OK)
}

fn chats_mentions(context: &mut Context) -> Result<i32> {
    let reference = context.args.first().cloned();
    let bot = context.opt("bot").map(str::to_owned);
    if context.args.len() > 1 || reference.is_none() == bot.is_none() {
        return Err(usage("Name a chat, or give --bot <bot>, not both."));
    }
    let found = context.call("chats.mentions", [reference.map_or(Value::Null, |reference| json!(reference)), bot.map_or(Value::Null, |bot| json!(bot))])?;
    context.print_with(&found, |list| {
        let section = |title: &str, key: &str, line: &dyn Fn(&Value) -> String| -> Option<String> {
            let entries = items(get(list, key));
            (!entries.is_empty()).then(|| format!("{title}:\n{}", entries.iter().map(line).collect::<Vec<_>>().join("\n")))
        };
        let parts: Vec<String> = [
            section("Projects", "projects", &|item| {
                format!(
                    "  {}{}{}",
                    safe(get(item, "name")),
                    if yes(get(item, "hint")) { format!(" ({})", safe(get(item, "hint"))) } else { String::new() },
                    if yes(get(item, "current")) { " (this chat's)" } else { "" }
                )
            }),
            section("Wiki pages", "wiki", &|item| format!("  {}   {}", safe(get(item, "title")), safe(get(item, "path")))),
            section("Files", "files", &|item| format!("  {}", safe(get(item, "path")))),
            section("Bots", "bots", &|item| format!("  @{}", safe(get(item, "name")))),
        ]
        .into_iter()
        .flatten()
        .collect();
        if parts.is_empty() { "Nothing can be mentioned.".to_owned() } else { parts.join("\n\n") }
    });
    Ok(Exit::OK)
}

fn chats_aside(context: &mut Context) -> Result<i32> {
    let Some(reference) = context.args.first().filter(|reference| !reference.is_empty()).cloned() else {
        return Err(usage(format!("{CHAT} Then give the question.")));
    };
    let words: Vec<String> = context.args[1..].to_vec();
    let file = context.opt("file").map(str::to_owned);
    let question = text_from(context, &words, "question", file.as_deref())?;
    let question = js::trim(&question).to_owned();
    if question.is_empty() {
        return Err(usage("Give the question as words, with `-` for standard input, or with --file <path>."));
    }
    let done = context.call("chats.aside", [json!(reference), json!(question)])?;
    context.print(&done, safe(get(&done, "answer")));
    Ok(Exit::OK)
}
