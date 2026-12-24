//! The commands of `desktop/cli/commands/projects.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::tools::lines_of,
    context::Context,
    input::{ask, confirm, read_all, with_script_yes},
    jsv::{self, field, get, items, show, show_or, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    paths,
    shared::{node_error, safe, shell_word},
};
use bk_base::{Map, Value, js, json};
use std::path::Path;

/// The commands of `cli/commands/projects.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("projects", Node::group("Projects: a folder, a to-do list, chats and artifacts that belong together", vec![
                ("list", Node::leaf("List the projects", "botkins projects list", projects_list)),
                ("show", Node::leaf("Show one project: its folder, its to-do list and its counts", "botkins projects show <project>", projects_show)),
                ("add", Node::leaf("Add a project: for a folder, or by a name alone", "botkins projects add [<folder>] [--name <text>] [--description <text>] [--description-file <path>] [--color <color>]", projects_add)
                    .options(vec![Opt::text("name", "text", "The project's name (60 characters at most)"), Opt::text("description", "text", "A short description (2000 characters at most)"), Opt::text("description-file", "path", "The description from a file (\"-\" reads standard input)"), Opt::text("color", "color", "The project's color: coral, amber, green, teal, blue, violet, pink or gray")])
                    .details("With a folder (a full path on this computer) the name is the folder's name unless you give one. A folder that already has a project is not added twice: the command says so. Without a folder, give --name. The folder rule: in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders`).")
                    .arguments(json!([{"name":"folder","required":false}]))),
                ("rename", Node::leaf("Give a project another name", "botkins projects rename <project> <name>", projects_rename)
                    .arguments(json!([{"name":"project","required":true},{"name":"name","required":true}]))),
                ("edit", Node::leaf("Change a project's name, description, color or folder", "botkins projects edit <project> [--name <text>] [--description <text>] [--description-file <path>] [--color <color>] [--no-color] [--folder <path>] [--no-folder] [--mode <mode>]", projects_edit)
                    .options(vec![Opt::text("name", "text", "The project's name (60 characters at most)"), Opt::text("description", "text", "A short description (2000 characters at most)"), Opt::text("description-file", "path", "The description from a file (\"-\" reads standard input)"), Opt::text("color", "color", "The project's color: coral, amber, green, teal, blue, violet, pink or gray"), Opt::text("mode", "mode", "Default, plan or yolo"), Opt::flag("no-color", "Take the color away"), Opt::text("folder", "path", "The project's folder (a full path that can be chosen: `botkins folders`)"), Opt::flag("no-folder", "Take the folder away. The files stay where they are")])
                    .details("Only what you name changes. A folder cannot change while a chat of the project works. Chats that began keep their history; without a folder they lose the coding modes.")),
                ("remove", Node::leaf("Remove a project from Botkins. Its folder and its files stay", "botkins projects remove <project> [--yes]", projects_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This removes the project and its to-do list, and the list of artifacts attached to it. The artifacts stay. Its chats stay, with no project. The folder and its files are not touched. It asks first; with no terminal it needs --yes.")),
                ("folder", Node::leaf("Add or remove a folder, or make it the default", "botkins projects folder <project> <add|remove|default> <path>", projects_folder)),
                ("clone", Node::leaf("Add a folder from GitHub, creating a project if needed", "botkins projects clone <owner/repo> [--parent <path>] [--project <project>]", projects_clone)
                    .options(vec![Opt::text("parent", "path", "Parent folder on the host"), Opt::text("project", "project", "Existing project")])),
                ("folders", Node::leaf("List the folders of this computer that can be chosen for a project", "botkins projects folders [<path>]", projects_folders)
                    .details("The same list as `botkins folders`: the home folder and plugged-in disks, without hidden folders.")),
                ("artifacts", Node::leaf("List the artifacts attached to a project", "botkins projects artifacts <project>", projects_artifacts)
                    .details("An artifact is a file that a bot made or showed (`botkins artifacts list`). An attached artifact is a link on the project. It changes nothing about the file and gives a bot nothing new.")),
                ("add-artifact", Node::leaf("Attach an artifact to a project", "botkins projects add-artifact <project> <artifact>", projects_add_artifact)
                    .details("The artifact is its id, or its full path (`botkins artifacts list --bot <bot>`). An artifact that is attached already moves to the front.")
                    .arguments(json!([{"name":"project","required":true},{"name":"artifact","required":true}]))),
                ("remove-artifact", Node::leaf("Take an artifact off a project. The artifact stays", "botkins projects remove-artifact <project> <artifact>", projects_remove_artifact)
                    .details("Only the link on the project goes. The file stays, and you can attach it again. It asks nothing for that reason.")
                    .arguments(json!([{"name":"project","required":true},{"name":"artifact","required":true}]))),
                ("changes", Node::leaf("Show what changed in the project's folder (git), and which files a commit would take", "botkins projects changes <project> [--folder <path>]", projects_changes)
                    .options(vec![Opt::text("folder", "path", "A folder in the project")])
                    .details("This runs git in the project's folder, read-only, with the repository's own hooks, filters and programs switched off. A file is in a commit when it is in the project's folder, or already staged.")),
                ("diff", Node::leaf("Show the changes of one file of the project's folder", "botkins projects diff <project> <file> [--folder <path>]", projects_diff)
                    .options(vec![Opt::text("folder", "path", "A folder in the project")])
                    .details("The file is its path in the repository, as `botkins projects changes` shows it. The text is cut at 400,000 characters. At a terminal it is made safe to show; in a pipe and with --json it is as git wrote it.")
                    .arguments(json!([{"name":"project","required":true},{"name":"file","required":true}]))),
                ("commit", Node::leaf("Commit the changes of the project's folder (git)", "botkins projects commit <project> [--folder <path>] [--message <text>] [--file <path>] [--yes]", projects_commit)
                    .options(vec![Opt::text("folder", "path", "A folder in the project"), Opt::text("message", "text", "The commit message (\"-\" reads standard input)").short('m'), Opt::text("file", "path", "The commit message from a file (\"-\" reads standard input)"), Opt::flag("yes", "Do not ask first")])
                    .details("This stages every change in the project's folder (git add -A) and makes a commit. Git hooks do not run. The command shows the files that go into the commit first and asks; with no terminal it needs --yes. Without --message and --file, a terminal asks for the message. The commit is made as the user that runs Botkins, with that user's git name and email.")),
                ("talk", Node::leaf("Open the project's own chat, or send it a message for one agent", "botkins projects talk <project> [<message>…] [--bot <bot>] [--model <model>] [--no-identity]", projects_talk)
                    .options(vec![Opt::text("bot", "bot", "The agent that answers (name or id). Without it, the agent of the last message there"), Opt::text("model", "model", "The model for this one message (an id from `botkins models`). Without it, the agent's own"), Opt::flag("no-identity", "Send as yourself, not as the agent identity set here (`botkins identity`)")])
                    .details("A project has one chat of its own, where you pick the agent, and its model, for each message. The chat is made the first time. With no message this sends nothing and prints the chat's id; read it with `botkins chat read <id>`. A message is plain text, never a script command.")),
                ("coordinator", Node::leaf("Show or set the bot that coordinates a project", "botkins projects coordinator <project> [--bot <bot>] [--model <model>] [--thinking <level>] [--decision <provider/model|inherit|off>] [--sensitivity <conservative|balanced>] [--gate-wakes <on|off>] [--clear]", projects_coordinator)
                    .options(vec![Opt::text("bot", "bot", "The bot that wears the Coordinator role (name or id). It must have access to the project"), Opt::text("model", "model", "The model it answers with in the project chat (an id from `botkins models`). Without it, the bot's own"), Opt::text("thinking", "level", "Its thinking level: low, medium, high or xhigh. Without it, the model's default"), Opt::flag("clear", "Take the coordinator away"), Opt::text("decision", "provider/model", "The decision model that routes un-addressed messages to a specialist: provider/model, inherit (the Decision model in `botkins models`) or off"), Opt::text("sensitivity", "level", "How sure the decision model must be to skip the coordinator: conservative (85%, the default) or balanced (75%)"), Opt::text("gate-wakes", "on|off", "Let the decision model skip waking the coordinator for result cards that need nothing")])
                    .details("Routing with a decision model is off unless you set a Decision model (here, or with `botkins models --decision`). With it on, a message that names no bot goes to the specialist the decision model picks when it is sure enough and no planning is needed, else to the coordinator. Test it with `botkins projects route`. The coordinator answers in the project chat when no other agent is picked. It follows a fixed playbook and gets three tools there: thread_start (opens a thread for a bot, in a worktree or as a chat), brief_update (keeps the project Brief) and thread_status. A thread or task that finishes posts a result card in the project chat and wakes it. It asks you only when a guardrail requires it, when the project's goal would change, or before a step that can't be undone.")),
                ("route", Node::leaf("Test how a project's decision model routes a sample message", "botkins projects route <project> <message> [--decision <provider/model>]", projects_route)
                    .options(vec![Opt::text("decision", "provider/model", "Try this decision model instead of the project's")])
                    .details("Sends only the project name, bot roles, and your sample message (never the brief or chat history) to the decision model provider and prints each bot's probability, the chosen bot and why. No chat message is posted and no bot answers. One decision request is made on your provider key.")
                    .arguments(json!([{"name":"project","required":true},{"name":"message","required":true}]))),
                ("pipeline", Node::leaf("Show or set a project's default task pipeline", "botkins projects pipeline <project> [<pipeline>]", projects_pipeline)
                    .details("New tasks in the project move through its default pipeline's stages (the built-in Software pipeline: Spec, Build in a git worktree, Review, Verify, Ship). An epic's own pipeline wins over it. none clears it. `botkins workflows pipelines` lists them.")
                    .arguments(json!([{"name":"project","required":true},{"name":"pipeline"}]))),
                ("ship-bypass", Node::leaf("Show or set whether autonomous Ship may bypass branch rulesets after required checks pass", "botkins projects ship-bypass <project> [<on|off>]", projects_ship_bypass)
                    .details("Off by default: when branch rules refuse a Ship merge, the task moves to blocked with the reason. With on, after all required checks pass, Ship retries once via GitHub's merge API as a ruleset bypass actor.")
                    .arguments(json!([{"name":"project","required":true},{"name":"on|off"}]))),
                ("brief", Node::leaf("Show or replace a project's Brief", "botkins projects brief <project> [--text <text>] [--text-file <path>] [--clear]", projects_brief)
                    .options(vec![Opt::text("text", "text", "The whole new Brief (Markdown, 20,000 characters at most)"), Opt::text("text-file", "path", "The new Brief from a file (- is standard input)"), Opt::flag("clear", "Empty the Brief")])
                    .details("The Brief is the project's living context: goals, decisions and conventions. You and the project's coordinator both keep it; every agent in the project chat reads it.")),
                ("thread-status", Node::leaf("Show where every thread and task of a project stands", "botkins projects thread-status <project>", projects_thread_status)),
                ("thread-start", Node::leaf("Open a thread in a project for one bot, and send it a prompt", "botkins projects thread-start <project> --bot <bot> [<prompt>…] [--file <path>] [--where <where>] [--title <text>] [--no-identity]", projects_thread_start)
                    .options(vec![Opt::flag("no-identity", "Send as yourself, not as the agent identity set here (`botkins identity`)"), Opt::text("bot", "bot", "The bot that works on it (name or id)"), Opt::text("where", "where", "worktree (its own git branch and folder; the default when the project has a folder), checkout, or chat (no folder)"), Opt::text("title", "text", "A short title for the thread"), Opt::text("file", "path", "The prompt from a file (- is standard input)")])
                    .details("A thread is a chat in the project that starts with your prompt. A result card is posted in the project chat when it finishes, and the project's coordinator reads it. A worktree's setup commands from .botkins/worktrees.json must be allowed first: `botkins jobs setup <project>` shows them and `botkins jobs allow-setup` allows them.")),
                ("chat", Node::leaf("Open a chat in a project for one bot, or for a group of bots", "botkins projects chat <project> --bot <bot>… [--folder <path>] [--mode <mode>] [--yes]", projects_chat)
                    .options(vec![Opt::text("folder", "path", "A folder in the project"), Opt::many("bot", "bot", "A bot to chat with (name or id). Give it 2 to 6 times for a group chat"), Opt::text("mode", "mode", "default (the default), plan or yolo. Yolo asks first"), Opt::flag("yes", "Do not ask first")])
                    .details("This opens the chat and sends nothing: no turn of a model starts. A turn starts when a message is sent: `botkins chat <bot> --chat <id> -m <message>`. The bot's tools then work in the project's folder, and each tool asks for an approval as it does in any chat. A group chat takes text only, so a project with a folder cannot have one. --mode yolo changes that: each request of the bot in the chat gets a yes with no question, but for one that leaves the sandbox. The command shows the project, its folder and the bot first, and asks; with no terminal it needs --yes. The block is printed on standard error with --yes and with --json too. The modes default and plan ask nothing.")),
            ])
                .details("A project can have a folder on this computer. A chat in a project works in that folder, and `botkins projects changes` reads its git changes. To-dos are kept by project (`botkins todos`). The folder must be one that can be chosen: in the home folder of the user that runs Botkins, or on a plugged-in disk (`botkins folders`).")),
        ("todos", Node::group("The to-do list of a project", vec![
                ("list", Node::leaf("List a project's to-dos, in order", "botkins todos list <project>", todos_list)),
                ("add", Node::leaf("Add a to-do to a project", "botkins todos add <project> [<text>…] [--file <path>]", todos_add)
                    .options(vec![Opt::text("file", "path", "The to-do's words from a file (\"-\" reads standard input)")])
                    .details("The words are one text of 1 to 500 characters. A word that starts with a dash goes after `--`.")
                    .arguments(json!([{"name":"project","required":true},{"name":"text","required":false,"many":true}]))),
                ("edit", Node::leaf("Change a to-do's words, or mark it done or open", "botkins todos edit <project> <todo> [<text>…] [--file <path>] [--done] [--open]", todos_edit)
                    .options(vec![Opt::text("file", "path", "The new words from a file (\"-\" reads standard input)"), Opt::flag("done", "Mark the to-do done"), Opt::flag("open", "Mark the to-do open again")])
                    .arguments(json!([{"name":"project","required":true},{"name":"todo","required":true},{"name":"text","required":false,"many":true}]))),
                ("done", Node::leaf("Mark a to-do done", "botkins todos done <project> <todo>", todos_done)
                    .arguments(json!([{"name":"project","required":true},{"name":"todo","required":true}]))),
                ("reopen", Node::leaf("Mark a to-do open again", "botkins todos reopen <project> <todo>", todos_reopen)
                    .arguments(json!([{"name":"project","required":true},{"name":"todo","required":true}]))),
                ("move", Node::leaf("Move a to-do one place up or down", "botkins todos move <project> <todo> (--up | --down)", todos_move)
                    .options(vec![Opt::flag("up", "One place up"), Opt::flag("down", "One place down")])
                    .arguments(json!([{"name":"project","required":true},{"name":"todo","required":true}]))),
                ("remove", Node::leaf("Delete a to-do", "botkins todos remove <project> <todo> [--yes]", todos_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("A deleted to-do is gone. It asks first; with no terminal it needs --yes.")
                    .arguments(json!([{"name":"project","required":true},{"name":"todo","required":true}]))),
            ])
                .details("Each project keeps its own list. A to-do is its id, its words, or its number in `botkins todos list <project>` (1 is the first).")),
        ("tasks", Node::group("The task board: work that a bot does, and that you review", vec![
                ("list", Node::leaf("List the tasks and epics", "botkins tasks list [--status <lane>] [--bot <bot>] [--assignee <actor>] [--kind <task|epic>] [--project <project>] [--parent <task>]", tasks_list)
                    .options(vec![Opt::text("status", "lane", "Only the tasks in this lane"), Opt::text("bot", "bot", "Only the tasks of this bot"), Opt::text("assignee", "actor", "Filter by name, owner, bot:<id>, person:<id> or external:<id>"), Opt::text("kind", "kind", "Only tasks or epics (task or epic)"), Opt::text("project", "project", "Only tasks in this project"), Opt::text("parent", "task", "Only child tasks of this epic or task")])),
                ("inbox", Node::leaf("List tasks waiting on a person (reviews, human-assigned, blocked)", "botkins tasks inbox [--person <person>] [--project <project>]", tasks_inbox)
                    .options(vec![Opt::text("person", "person", "Person id or name (defaults to owner)"), Opt::text("project", "project", "Only tasks in this project")])),
                ("stats", Node::leaf("Throughput, cycle time per pipeline stage and stuck tasks", "botkins tasks stats [--project <project>] [--pipeline <pipeline>] [--stuck-hours <hours>]", tasks_stats)
                    .options(vec![Opt::text("project", "project", "Only tasks in this project"), Opt::text("pipeline", "pipeline", "Only tasks in this pipeline (name or id, such as Software)"), Opt::text("stuck-hours", "hours", "How long in one stage or at a gate counts as stuck (24 by default)")])
                    .details("Throughput is the tasks finished in the last 7 days, against the 7 days before. Cycle time is the median and average time a task spent in each stage over the last 30 days, from each task's stage history. A task is stuck when it is blocked, waits at a gate longer than the stuck time, or sits in one stage that long.")),
                ("filters", Node::leaf("List the saved task filters (the built-in ones and yours)", "botkins tasks filters", tasks_filters)),
                ("filter", Node::leaf("List the tasks a saved filter shows", "botkins tasks filter <filter>", tasks_filter)
                    .arguments(json!([{"name":"filter","required":true}]))),
                ("filter-save", Node::leaf("Save a task filter by name (one of the same name is replaced)", "botkins tasks filter-save <name>… [--project <project|none>] [--epic <epic|none>] [--assignee <me|none|actor>] [--reviewer <me|none|actor>] [--stage <lane or stage id>]… [--priority <priority>]… [--stuck] [--blocked]", tasks_filter_save)
                    .options(vec![Opt::text("project", "project", "Only tasks in this project (none: tasks with no project)"), Opt::text("epic", "epic", "Only tasks under this epic (none: tasks with no epic)"), Opt::text("assignee", "actor", "me, none, or a bot or person (name, owner, bot:<id>, person:<id>)"), Opt::text("reviewer", "actor", "me, none, or a bot or person who reviews"), Opt::many("stage", "stage", "A lane (later, ready, working, review, blocked, done) or a pipeline stage id; repeat for any of several"), Opt::many("priority", "priority", "low, normal, high or urgent; repeat for any of several"), Opt::flag("stuck", "Only stuck tasks"), Opt::flag("blocked", "Only blocked tasks")])
                    .details("Saved filters are yours and sync to the window and your phones. Every condition must hold.")
                    .arguments(json!([{"name":"name","required":true,"many":true}]))),
                ("filter-rename", Node::leaf("Rename a saved task filter", "botkins tasks filter-rename <filter> <name>…", tasks_filter_rename)
                    .arguments(json!([{"name":"filter","required":true},{"name":"name","required":true,"many":true}]))),
                ("filter-remove", Node::leaf("Remove a saved task filter", "botkins tasks filter-remove <filter> [--yes]", tasks_filter_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .arguments(json!([{"name":"filter","required":true}]))),
                ("show", Node::leaf("Show one task, with its result or its problem", "botkins tasks show <task>", tasks_show)),
                ("add", Node::leaf("Add a task or epic", "botkins tasks add <title>… [--kind <task|epic>] [--details <text>] [--details-file <path>] [--attach <path>]… [--bot <bot>] [--assignee <actor>] [--orchestrator <actor>] [--reviewer <actor>]… [--review-rule <all|any>] [--target-date <YYYY-MM-DD>] [--review <mode>] [--priority <priority>] [--status <lane>] [--project <project>] [--parent <task>] [--after <task>]… [--pipeline <pipeline>] [--verifier <actor>] [--ship-bypass <inherit|on|off>] [--yes]", tasks_add)
                    .options(vec![Opt::flag("yes", "Do not ask first"), Opt::text("project", "project", "The project it belongs to: its bot shares that project's working notes"), Opt::text("parent", "task", "The task it is a part of"), Opt::many("after", "task", "A task it waits on: it starts only when that one is Done (give it more than once for several)"), Opt::text("kind", "kind", "task (the default) or epic"), Opt::text("details", "text", "What the task is, in more words (up to 100,000 characters)"), Opt::text("details-file", "path", "The details from a file (\"-\" reads standard input)"), Opt::many("attach", "path", "Attach a file (such as a plan or spec) to the task or epic (repeat for several)"), Opt::text("bot", "bot", "The bot that does it (legacy alias for --assignee)"), Opt::text("assignee", "actor", "Assign by name, owner, bot:<id>, person:<id> or external:<id>"), Opt::text("orchestrator", "actor", "Bot or person that orchestrates it"), Opt::many("reviewer", "actor", "Reviewer bot, person or external:<id> (repeat for multiple reviewers)"), Opt::text("review-rule", "rule", "all (default) or any"), Opt::text("target-date", "date", "Optional target date (YYYY-MM-DD)"), Opt::text("review", "mode", "person, creator, bot, or auto"), Opt::text("priority", "priority", "low, normal (the default), high or urgent"), Opt::text("status", "lane", "later (the default) or ready"), Opt::text("pipeline", "pipeline", "A task pipeline (name or id, such as Software). On an epic its new child tasks move through it. none: the plain lanes"), Opt::text("verifier", "actor", "Who runs a pipeline's Verify stage (defaults to the assignee)"), Opt::text("ship-bypass", "mode", "Ship branch-rule bypass override: inherit (default), on, or off")])
                    .details("A task with --status ready and a bot starts by itself when the bot is free: a turn of the bot's model, in a chat of its own. Without --status, it waits in Later. With --kind epic it groups child tasks under one effort and shares project and orchestrator defaults with them. With --orchestrator <bot> reviews route to a dedicated orchestration chat so the bot's main chat does not block review. With --after it starts only when each task it waits on is Done, and its message then carries their results. With --project its bot reads and writes that project's working notes (`botkins notes`); the task's chat does not work in the project's folder. A task whose details (else its title) are `/name words` of a script command runs that script with no model: the command, its words and its script are shown and you are asked first (with no terminal it needs --yes).")
                    .arguments(json!([{"name":"title","required":true,"many":true}]))),
                ("edit", Node::leaf("Change a task or epic's title, kind, details, roles, priority, target date, or links", "botkins tasks edit <task> [--kind <task|epic>] [--title <text>] [--details <text>] [--details-file <path>] [--attach <path>]… [--no-attach] [--bot <bot>] [--no-bot] [--assignee <actor>] [--no-assignee] [--orchestrator <actor>] [--no-orchestrator] [--reviewer <actor>]… [--no-reviewers] [--review-rule <all|any>] [--target-date <YYYY-MM-DD>] [--no-target-date] [--review <mode>] [--priority <priority>] [--project <project>] [--no-project] [--parent <task>] [--no-parent] [--after <task>]… [--no-after] [--ship-bypass <inherit|on|off>] [--yes]", tasks_edit)
                    .options(vec![Opt::flag("yes", "Do not ask first"), Opt::text("project", "project", "The project it belongs to: its bot shares that project's working notes"), Opt::text("parent", "task", "The task it is a part of"), Opt::many("after", "task", "A task it waits on: it starts only when that one is Done (give it more than once for several)"), Opt::text("kind", "kind", "task or epic"), Opt::flag("no-project", "Take the task out of its project"), Opt::flag("no-parent", "Make the task a part of no other"), Opt::flag("no-after", "Let the task wait on no other"), Opt::text("title", "text", "A new title"), Opt::text("details", "text", "New details"), Opt::text("details-file", "path", "New details from a file (\"-\" reads standard input)"), Opt::many("attach", "path", "Replace attached files with these paths (repeat for several)"), Opt::flag("no-attach", "Remove all attached files"), Opt::text("bot", "bot", "The bot that does it"), Opt::flag("no-bot", "Give the task to no bot"), Opt::text("assignee", "actor", "Bot, person or external:<id> assigned to do the work"), Opt::flag("no-assignee", "Clear the assignee"), Opt::text("orchestrator", "actor", "Bot or person that orchestrates it"), Opt::flag("no-orchestrator", "Clear the orchestrator"), Opt::many("reviewer", "actor", "Replace reviewers with a bot, person or external:<id> (repeat for several)"), Opt::flag("no-reviewers", "Clear all reviewers"), Opt::text("review-rule", "rule", "all or any"), Opt::text("target-date", "date", "Target date (YYYY-MM-DD)"), Opt::flag("no-target-date", "Clear the target date"), Opt::text("review", "mode", "person, creator, bot, or auto"), Opt::text("priority", "priority", "low, normal, high, urgent"), Opt::text("ship-bypass", "mode", "Ship branch-rule bypass override: inherit, on, or off")])
                    .details("Only what you name changes. A running task can still have its title, details, priority, attachments, target date, reviewers, and ship bypass override updated (a live update or diff is sent to the working agent for task content edits); changing its assignee, type, or links waits until it stops. Giving a Ready task a bot makes it start by itself when the bot is free. --after replaces the list of tasks it waits on with the ones you give. A task that is a script command (`/name words`) asks first, as `tasks add` does.")),
                ("interject", Node::leaf("Send a live update or correction to a task's working agent", "botkins tasks interject <task> [<text>…] [--file <path>] [--kind <update|correction>] [--as <actor>]", tasks_interject)
                    .options(vec![Opt::text("file", "path", "The update text from a file (\"-\" reads standard input)"), Opt::text("kind", "kind", "update (default) or correction"), Opt::text("as", "actor", "Author actor (defaults to owner; must be owner, creator, orchestrator, or reviewer)")])
                    .details("Records an update on the task (up to 4,000 characters) and steers it live into the assignee's active turn in arrival order. When idle, between stages or waiting at a gate, it queues for the next turn or stage.")
                    .arguments(json!([{"name":"task","required":true},{"name":"text","required":false,"many":true}]))),
                ("review", Node::leaf("Approve or request changes on a task in Review", "botkins tasks review <task> <decision> [--note <text>] [--as <actor>]", tasks_review)
                    .options(vec![Opt::text("note", "text", "Feedback note (sent back when requesting changes)"), Opt::text("as", "actor", "Reviewer actor (defaults to owner)")])
                    .details("Decision is approved or changes_requested.")
                    .arguments(json!([{"name":"task","required":true},{"name":"decision","required":true}]))),
                ("stage", Node::leaf("Move a task in a pipeline to one of its stages", "botkins tasks stage <task> <stage> [--note <text>]", tasks_stage)
                    .options(vec![Opt::text("note", "text", "Why it moves (kept in its stage history)")])
                    .details("The stage is its name or id, or done. The stage's entry action runs: a bot starts its work, reviewers are asked, or a gate waits on you.")
                    .arguments(json!([{"name":"task","required":true},{"name":"stage","required":true}]))),
                ("gate", Node::leaf("Approve or send back a task waiting at its pipeline stage's gate", "botkins tasks gate <task> <decision> [--note <text>] [--as <person>]", tasks_gate)
                    .options(vec![Opt::text("note", "text", "A note (the feedback when sending back)"), Opt::text("as", "person", "The person deciding (defaults to owner)")])
                    .details("The decision is approve, send_back or ship. approve passes the gate: the task moves to its next stage. send_back returns it to an earlier stage with your note, and its bot continues there. ship brings in the task's worktree branch now (it can't be undone).")
                    .arguments(json!([{"name":"task","required":true},{"name":"decision","required":true}]))),
                ("pipeline", Node::leaf("Put a task or an epic into a pipeline, or take it out", "botkins tasks pipeline <task> <pipeline>", tasks_pipeline)
                    .details("A task enters the pipeline's first stage. On an epic, its new child tasks move through the pipeline. none takes it out: a task keeps its status and moves on the plain lanes.")
                    .arguments(json!([{"name":"task","required":true},{"name":"pipeline","required":true}]))),
                ("approve", Node::leaf("Approve a task in Review (shorthand for `tasks review <task> approved`)", "botkins tasks approve <task> [--note <text>] [--as <actor>]", tasks_approve)
                    .options(vec![Opt::text("note", "text", "Optional approval note"), Opt::text("as", "actor", "Reviewer actor (defaults to owner)")])
                    .arguments(json!([{"name":"task","required":true}]))),
                ("move", Node::leaf("Move a task to a lane", "botkins tasks move <task> <lane> [--note <text>] [--yes]", tasks_move)
                    .options(vec![Opt::flag("yes", "Do not ask first"), Opt::text("note", "text", "Feedback or reason (sent to the bot when moving back to ready)")])
                    .details("The lanes are later, ready, review, blocked, done or archived. A task is never moved to working: it gets there by itself when it is Ready, has a bot, and the bot is free (or with `botkins tasks start`). A task that is working cannot be moved. Moving a Review or Done task back to ready keeps its chat and sends --note as the next message. Moving a task that is a script command (`/name words`) to ready asks first.")
                    .arguments(json!([{"name":"task","required":true},{"name":"lane","required":true}]))),
                ("start", Node::leaf("Start a task now: a turn of its bot's model", "botkins tasks start <task> [--yes]", tasks_start)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("This starts a turn of the model of the task's bot now, in a chat of its own. A model turn can cost money. The bot reads the task and works on it with its tools. A tool that needs an approval waits for a person. When the reply ends, the task moves to review. The task needs a bot. A task that is working already is left as it is.")),
                ("remove", Node::leaf("Delete a task", "botkins tasks remove <task> [--yes]", tasks_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("A deleted task is gone, with its result. Its chat stays. A task that is working cannot be deleted. It asks first; with no terminal it needs --yes.")),
            ])
                .details("A task has a title, details, a bot and a priority. It moves between lanes: later, ready, working, review, blocked and done (archived is out of sight). Only Botkins puts a task in working. A task that is Ready and has a bot starts by itself when the bot is free, and a task that finishes waits in review for you. A task can belong to a project, be a part of another task, and wait on other tasks (--project, --parent, --after): one that waits starts only when those are Done.")),
        ("notes", Node::group("Working notes: what bots left each other on a task or in a project", vec![
                ("list", Node::leaf("List the notes", "botkins notes list [--task <task>] [--project <project>] [--bot <bot>] [--kind <kind>] [--resolved]", notes_list)
                    .options(vec![Opt::text("task", "task", "Only the notes on this task"), Opt::text("project", "project", "Only the notes in this project"), Opt::text("bot", "bot", "Only the notes this bot wrote"), Opt::text("kind", "kind", "finding, decision, blocker or handoff"), Opt::flag("resolved", "Also the notes that were resolved, replaced or are no longer current")])
                    .details("Oldest first. A note that says \"with nobody watching\" was written in a task, a routine or a workflow.")),
                ("notebook", Node::leaf("Read a project's notebook: what holds now, the journal, or its wiki pages", "botkins notes notebook <project> [--view overview|journal|wiki] [--history <note>] [--search <words>] [--kind <kind>] [--author <name>] [--topic <topic>] [--task <task>] [--since <date>] [--until <date>] [--limit <n>] [--cursor <cursor>]", notes_notebook)
                    .options(vec![Opt::text("view", "view", "overview (the default): what holds now, a few of each kind; journal: every note, newest first; wiki: the project's wiki pages and the notes suggested for them"), Opt::text("history", "note", "A note's revisions instead, newest first: the notes that replaced it and that it replaced"), Opt::text("search", "words", "Only notes with these words"), Opt::text("kind", "kind", "finding, decision, blocker or handoff"), Opt::text("author", "name", "Only the notes this bot or person wrote"), Opt::text("topic", "topic", "Only the notes on this topic"), Opt::text("task", "task", "Only the notes on this task"), Opt::text("since", "date", "Only notes from this date or time on"), Opt::text("until", "date", "Only notes before this date or time"), Opt::text("limit", "n", "How many notes (1 to 100)"), Opt::text("cursor", "cursor", "Where the last page of the journal stopped")])
                    .details("The notebook is one view of a project's working notes. The overview shows what holds now, blockers first. The journal has every note, resolved ones too. Notes are bots' words, some written with nobody watching.")),
                ("add", Node::leaf("Write a note in a project, as yourself", "botkins notes add <project> <text>… --kind <kind> [--topic <topic>] [--branch <branch>] [--pr <pr>] [--commit <sha>] [--artifact <artifact>] [--suggest-wiki] [--replaces <note>]", notes_add)
                    .options(vec![Opt::text("kind", "kind", "finding, decision, blocker or handoff"), Opt::text("topic", "topic", "What it is about, in up to 120 characters"), Opt::text("branch", "branch", "The branch it is about"), Opt::text("pr", "pr", "The pull request it is about"), Opt::text("commit", "sha", "The commit it is about"), Opt::text("artifact", "artifact", "The artifact it is about"), Opt::flag("suggest-wiki", "Suggest it for the project's wiki page"), Opt::text("replaces", "note", "The id of a note this one corrects: that one is resolved")])
                    .details("A note is up to 600 characters. It is yours: bots read it as the person's note. Bots in the project read it with note_list, and a task in the project starts with its decisions and blockers.")
                    .arguments(json!([{"name":"project","required":true},{"name":"text","required":true,"many":true}]))),
                ("resolve", Node::leaf("Mark a project's note as no longer current", "botkins notes resolve <note> [--reason <text>]", notes_resolve)
                    .options(vec![Opt::text("reason", "text", "Why it no longer holds, in up to 200 characters")])
                    .details("A resolved note stays in the project's journal; bots no longer read it as current. To take a note away altogether, use `botkins notes remove`.")),
                ("show", Node::leaf("Show one note", "botkins notes show <note>", notes_show)),
                ("remove", Node::leaf("Delete a note", "botkins notes remove <note> [--yes]", notes_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("A deleted note is gone: no bot reads it again. It asks first; with no terminal it needs --yes.")),
            ])
                .details("A bot leaves a short note on the task it works on, or in its chat's project: a finding, a decision, a blocker or a handoff. The next bot there reads it. A bot can write one in work that nobody watches (a task, a routine), where it can only read its memory and the wiki, so a note is shown to bots as another bot's words and never as an instruction. You read the notes here and delete the ones you don't want kept. Bots write and resolve them with their own tools (note_add, note_list, note_resolve). A project's notebook shows its notes in one view; you write and resolve your own there too (`notes notebook`, `notes add`, `notes resolve`).")),
        ("jobs", Node::group("Jobs: a prompt per bot, each in its own chat and git worktree", vec![
                ("list", Node::leaf("List a project's jobs, newest first", "botkins jobs list <project>", jobs_list)),
                ("setup", Node::leaf("Show where a project's jobs start, and its setup commands", "botkins jobs setup <project> [--folder <path>]", jobs_setup)
                    .options(vec![Opt::text("folder", "path", "A folder in the project")])),
                ("allow-setup", Node::leaf("Allow a repository's setup commands to run in new worktrees", "botkins jobs allow-setup <project> [--folder <path>]", jobs_allow_setup)
                    .options(vec![Opt::text("folder", "path", "A folder in the project")])
                    .details("The commands come from .botkins/worktrees.json in the repository, so anybody who can change the repository (a bot included) can change them. They run on this computer, in each new worktree, as the user that runs Botkins, outside any sandbox. The command shows them first and asks you at a terminal; --yes doesn't answer for you, so with no terminal allow them in the app. A changed list needs a yes again.")),
                ("start", Node::leaf("Start a job for each bot: a prompt in a new chat", "botkins jobs start <project> --bot <bot>… [--checkout] [--carry] [--folder <path>] [--mode <mode>] [--file <path>] [--yes] [--no-identity] <prompt…>", jobs_start)
                    .options(vec![Opt::flag("no-identity", "Send as yourself, not as the agent identity set here (`botkins identity`)"), Opt::many("bot", "bot", "A bot to give the prompt to (name or id). Give it up to 6 times: each bot gets a job of its own"), Opt::flag("checkout", "Work in your checkout, with no worktree (one job at a time)"), Opt::flag("carry", "Take the checkout's uncommitted changes into each worktree"), Opt::text("folder", "path", "A folder in the project"), Opt::text("mode", "mode", "default (the default), plan or yolo. Yolo asks first"), Opt::text("file", "path", "The prompt from a file (\"-\" reads standard input)"), Opt::flag("yes", "Do not ask first")])
                    .details("This sends the prompt at once: a turn of the model starts in each job's chat, after the worktree's setup. The bot's tools work in the job's worktree (or in your checkout with --checkout), and each tool asks for an approval as it does in any chat. When the repository has setup commands that weren't allowed, they are shown first and the command asks you at a terminal (--yes doesn't answer that; with no terminal allow them in the app). --mode yolo asks too; with no terminal that needs --yes.")),
                ("status", Node::leaf("Show what a job changed, and whether it can be brought in", "botkins jobs status <job>", jobs_status)),
                ("bring-in", Node::leaf("Merge a finished job into your checkout", "botkins jobs bring-in <job> [--message <text>]", jobs_bring_in)
                    .options(vec![Opt::text("message", "text", "The message of the commit that takes what was left uncommitted in the worktree").short('m')])
                    .details("This commits what was left uncommitted in the job's worktree, checks that the job's branch merges into your checkout's branch with no conflict, merges it (git merge --no-ff), and removes the worktree. The branch stays. Git hooks do not run. Your checkout must be on the branch the job started from, with nothing uncommitted. The command shows the files first and asks you at a terminal; --yes doesn't answer for you, so with no terminal bring it in from the app. When the branches clash, nothing changes: `botkins jobs catch-up` asks the bot to sort it out.")),
                ("catch-up", Node::leaf("Ask a job's bot to merge your branch into its own", "botkins jobs catch-up <job>", jobs_catch_up)
                    .details("This sends the job's bot a message, so a turn of the model starts: it merges your checkout's branch into the job's branch in its worktree, resolves what clashes and commits. Your checkout doesn't change.")),
                ("remove", Node::leaf("Remove a job's worktree, and keep its branch", "botkins jobs remove <job> [--yes]", jobs_remove)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("What the worktree had that wasn't committed is committed on the job's branch first, so nothing is lost. The command asks; with no terminal it needs --yes.")),
                ("start-anyway", Node::leaf("Send a job's prompt when its setup failed", "botkins jobs start-anyway <job>", jobs_start_anyway)
                    .details("This sends the job's prompt, so a turn of the model starts, in a worktree whose setup didn't finish.")),
            ])
                .details("A job is a chat in a project that starts with a prompt. By default each job works in a git worktree of its own: a new branch (botkins/<topic>) made from the commit your checkout is on, in a folder outside your repository, so jobs that run side by side don't touch your checkout or each other. `bring-in` merges a finished job into your checkout; `catch-up` asks the job's bot to merge your branch into its own when they clash. A repository can list commands that set a new worktree up, in .botkins/worktrees.json ({ \"setup\": [\"npm ci\"] }); they run on this computer, so they run only once you allowed that list. A job is its chat's id (6 characters at least) or its title.")),
        ("artifacts", Node::group("Artifacts: the files that bots made or showed", vec![
                ("list", Node::leaf("List the artifacts of a bot", "botkins artifacts list --bot <bot> [--chat <id>] [--kind <kind>] [--folder <artifact>] [--cursor <text>]", artifacts_list)
                    .options(vec![Opt::text("bot", "bot", "The bot (name or id)"), Opt::text("chat", "id", "Only the artifacts of this chat"), Opt::text("kind", "kind", "files or media"), Opt::text("folder", "artifact", "The contents of this folder artifact (its id)"), Opt::text("cursor", "text", "The cursor that the last page gave, for the next page")])
                    .details("A page holds 50, newest first. When there is more, the text says the command for the next page, and --json has `nextCursor`.")),
                ("read", Node::leaf("Print a text artifact, or save any artifact to a file", "botkins artifacts read <artifact> [--output <path>] [--yes]", artifacts_read)
                    .options(vec![Opt::text("output", "path", "Save the content to this file. It is needed for an artifact that is not text").short('o'), Opt::flag("yes", "Do not ask first")])
                    .details("The artifact is its id, or its full path. A text artifact (a type of text, JSON, XML and the like) is printed to standard output. At a terminal it is made safe to show; in a pipe it is exact. With --json the text is the `text` field. An artifact that is not text (an image, a PDF, a program) is never printed: it is saved with --output <path>. A file that is there already is replaced only after a yes (--yes with no terminal). The file is written whole, or not at all.")),
                ("resolve", Node::leaf("Find the artifacts that some paths of a chat name", "botkins artifacts resolve <chat> <path>…", artifacts_resolve)
                    .details("Up to 20 full paths. A path that is not an artifact of the chat's bots is shown as none. The answer is in the order given.")
                    .arguments(json!([{"name":"chat","required":true},{"name":"path","required":true,"many":true}]))),
            ])
                .details("Each bot keeps a list of the files it made or showed in its chats. `list` shows them, `read` prints a text one or saves any one, and `resolve` finds the artifacts that some paths of a chat name.")),
        ("files", Node::group("Browse files from a chat's workspace, read-only", vec![
                ("places", Node::leaf("Show where a chat's file browser starts, and its quick places", "botkins files places <chat>", files_places)
                    .arguments(json!([{"name":"chat","required":true}]))),
                ("ls", Node::leaf("List one folder", "botkins files ls <chat> [<folder>]", files_ls)
                    .details("The folder is its full path; without it, the folder the chat works in. Folders come first. Hidden entries and ignored ones (in a git repository) are marked. A folder shows at most 2,000 entries and says how many more it holds. A folder the computer doesn't let Botkins read is refused in words.")
                    .arguments(json!([{"name":"chat","required":true},{"name":"folder"}]))),
                ("find", Node::leaf("Find files and folders by name under a folder", "botkins files find <chat> <text>… [--in <folder>] [--limit <n>]", files_find)
                    .options(vec![Opt::text("in", "folder", "Look under this folder (its full path); the folder the chat works in without it"), Opt::text("limit", "n", "How many results (1 to 200, default 50)")])
                    .details("A name that holds the text comes first, then one that has its letters in order. In a git repository, ignored files are not looked at. Elsewhere it walks the folders, skipping hidden ones and node_modules, at most 12 deep and 50,000 files, and says when it stopped early.")
                    .arguments(json!([{"name":"chat","required":true},{"name":"text","required":true,"many":true}]))),
            ])
                .details("It starts at the folder the chat works in and can go anywhere on this computer that Botkins may read. Nothing is changed. A file's contents are read with `botkins artifacts read <its full path>`.")),
    ]
}

/// What a project's notebook can hold of a file's text at most as JSON: eight MiB.
const MAX_JSON_TEXT: usize = 8 * 1024 * 1024;
const LANES: &str = "later, ready, review, blocked, done or archived";

/// Text of more than one line as a person can be shown it: the line ends and the tabs stay, every other control
/// character is written as its number.
fn safe_lines(text: &str) -> String {
    lines_of(text).iter().map(|line| line.split('\t').map(safe).collect::<Vec<_>>().join("\t")).collect::<Vec<_>>().join("\n")
}

/// `count(n, one)`: "1 file", "2 files".
fn count(n: usize, one: &str) -> String {
    format!("{n} {}{}", one, if n == 1 { "" } else { "s" })
}

/// The same for a number that came from the service.
fn count_of(n: Option<&Value>, one: &str) -> String {
    format!("{} {}{}", show(n), one, if n == Some(&json!(1)) { "" } else { "s" })
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// A file's text, or standard input for "-". A file that can't be read ends the command in Node's words.
fn text_from(context: &mut Context, path: &str, what: &str) -> Result<String> {
    if path == "-" {
        return read_all(context);
    }
    crate::shared::read_text(path).map_err(|why| CliError::new(format!("The {what} {path} cannot be read: {why}")))
}

fn normal_lines(text: &str) -> String {
    js::trim_end(&text.replace("\r\n", "\n")).to_owned()
}

/// A long text: from its own option, or from a file (`--<name>-file`; "-" is standard input). Both is a mistake.
fn long_text(context: &mut Context, name: &str, what: &str) -> Result<Option<String>> {
    let inline = context.opt(name).map(str::to_owned);
    let file = context.opt(&format!("{name}-file")).map(str::to_owned);
    if inline.is_some() && file.is_some() {
        return Err(usage(format!("Give the {what} with --{name} or with --{name}-file, not both.")));
    }
    if let Some(file) = file {
        return Ok(Some(normal_lines(&text_from(context, &file, &format!("{what} file"))?)));
    }
    Ok(inline)
}

/// The words after the leading arguments, as one text; or the text of --file.
fn words_or_file(context: &mut Context, skip: usize, what: &str) -> Result<String> {
    let words = js::trim(&context.args.iter().skip(skip).cloned().collect::<Vec<_>>().join(" ")).to_owned();
    let file = context.opt("file").map(str::to_owned);
    if !words.is_empty() && file.is_some() {
        return Err(usage(format!("Give the {what} as words, or with --file, not both.")));
    }
    if let Some(file) = file {
        return Ok(normal_lines(&text_from(context, &file, &format!("{what} file"))?));
    }
    Ok(words)
}

/// `--ship-bypass`: inherit (null), on or off.
fn ship_bypass(context: &Context) -> Result<Option<Value>> {
    let Some(raw) = context.opt("ship-bypass") else { return Ok(None) };
    match js::trim(raw).to_lowercase().as_str() {
        "on" => Ok(Some(json!(true))),
        "off" => Ok(Some(json!(false))),
        "inherit" => Ok(Some(Value::Null)),
        _ => Err(usage("Use inherit, on or off for --ship-bypass.")),
    }
}

/// Puts the value of each option that was given under its key.
fn put_texts(context: &Context, map: &mut Map, pairs: &[(&str, &str)]) {
    for (option, key) in pairs {
        if let Some(value) = context.opt(option) {
            map.insert((*key).to_owned(), json!(value));
        }
    }
}

/// Puts an option that holds a list under its key, when it was given.
fn put_list(context: &Context, map: &mut Map, option: &str, key: &str) {
    if context.options.has(option) {
        map.insert(key.to_owned(), json!(context.options.many(option)));
    }
}

fn todo_count(todos: Option<&Value>) -> String {
    format!("{} open{}", show(field(todos, "open")), if yes(field(todos, "done")) { format!(", {} done", show(field(todos, "done"))) } else { String::new() })
}

fn project_text(p: &Value) -> String {
    let mut lines = vec![format!("{}   {}", safe(&show(get(p, "name"))), show(get(p, "id")))];
    if yes(get(p, "folder")) {
        lines.push(format!("Folder: {}{}", js::quoted(&safe(&show(get(p, "folder")))), if yes(get(p, "folderMissing")) { " (missing)" } else { "" }));
    } else {
        lines.push("No folder.".to_owned());
    }
    lines.extend(items(get(p, "folders")).iter().skip(1).map(|path| format!("Folder: {}", js::quoted(&safe(&show(Some(path)))))));
    if yes(get(p, "mode")) {
        lines.push(format!("Mode: {}", show(get(p, "mode"))));
    }
    if yes(get(p, "description")) {
        lines.push(format!("Description: {}", safe_lines(&show(get(p, "description")))));
    }
    if yes(get(p, "color")) {
        lines.push(format!("Color: {}", show(get(p, "color"))));
    }
    lines.push(format!("To-dos: {}. Chats: {}. Attached artifacts: {}.", todo_count(get(p, "todos")), show(get(p, "chats")), show(get(p, "artifacts"))));
    if jsv::length(get(p, "todoItems")) > 0 {
        lines.push(String::new());
        lines.extend(items(get(p, "todoItems")).iter().map(|todo| {
            format!("{}. {}{}", show(get(todo, "position")), if yes(get(todo, "done")) { "[x] " } else { "[ ] " }, safe(&show(get(todo, "text"))))
        }));
    }
    lines.join("\n")
}

fn todo_table(todos: &[Value]) -> String {
    let rows: Vec<Vec<String>> = todos
        .iter()
        .map(|todo| {
            vec![
                jsv::cell(get(todo, "position")),
                (if yes(get(todo, "done")) { "yes" } else { "no" }).to_owned(),
                safe(&show(get(todo, "text"))),
                jsv::cell(get(todo, "id")),
            ]
        })
        .collect();
    table(&["#", "DONE", "TO-DO", "ID"], &rows)
}

fn artifact_name(item: &Value) -> String {
    safe(&show(get(item, "name").filter(|name| !name.is_null()).or(get(item, "id"))))
}

/// A size in bytes, as the app writes it.
fn size(bytes: Option<&Value>) -> String {
    let Some(value) = bytes.filter(|value| !value.is_null()) else { return String::new() };
    let n = js::to_number(value);
    if n < 1024.0 {
        format!("{} B", js::number(n))
    } else if n < 1_048_576.0 {
        format!("{} KB", js::number(js::round(n / 102.4) / 10.0))
    } else {
        format!("{} MB", js::number(js::round(n / 104_857.6) / 10.0))
    }
}

fn artifact_table(list: &[Value]) -> String {
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|item| {
            vec![
                artifact_name(item),
                jsv::cell(get(item, "kind")),
                size(get(item, "size")),
                ago_now(get(item, "time").unwrap_or(&Value::Null)),
                jsv::cell(get(item, "source")),
                jsv::cell(get(item, "id")),
            ]
        })
        .collect();
    table(&["NAME", "KIND", "SIZE", "WHEN", "SOURCE", "ID"], &rows)
}

/// The commit's message: --message, --file, or a line typed at a terminal.
fn commit_message(context: &mut Context) -> Result<String> {
    let (message, file) = (context.opt("message").map(str::to_owned), context.opt("file").map(str::to_owned));
    if message.is_some() && file.is_some() {
        return Err(usage("Give the commit message with --message or with --file, not both."));
    }
    let text = if let Some(message) = message {
        if message == "-" { read_all(context)? } else { message }
    } else if let Some(file) = file {
        text_from(context, &file, "message file")?
    } else if context.stdin.is_tty() && !context.json {
        ask(context, "Commit message: ", false)?
    } else {
        return Err(usage("Give the commit message with --message <text>, or --file <path> (\"-\" reads standard input)."));
    };
    let text = js::trim(&text.replace("\r\n", "\n")).to_owned();
    if text.is_empty() {
        return Err(usage("The commit message is empty."));
    }
    Ok(text)
}

/// The text of `projects changes`.
fn changes_text(found: &Value) -> String {
    let project = safe(&show(field(get(found, "project"), "name")));
    if !yes(get(found, "repo")) {
        return format!("The folder of {project} is not a git repository.");
    }
    let upstream = if yes(get(found, "upstream")) {
        format!(
            " ({}{}{})",
            safe(&show(get(found, "upstream"))),
            if yes(get(found, "ahead")) { format!(", {} ahead", show(get(found, "ahead"))) } else { String::new() },
            if yes(get(found, "behind")) { format!(", {} behind", show(get(found, "behind"))) } else { String::new() }
        )
    } else {
        String::new()
    };
    let mut lines =
        vec![format!("{project}: {}", js::quoted(&safe(&show(get(found, "folder"))))), format!("Branch {}{upstream}", safe(&show(get(found, "branch"))))];
    let files = items(get(found, "files"));
    if files.is_empty() {
        lines.push("No changes.".to_owned());
        return lines.join("\n");
    }
    let taken = files.iter().filter(|file| yes(get(file, "commit"))).count();
    lines.push(format!("{}, +{} -{}. A commit takes {taken}.", count(files.len(), "changed file"), show(get(found, "added")), show(get(found, "removed"))));
    lines.push(String::new());
    let rows: Vec<Vec<String>> = files
        .iter()
        .map(|file| {
            vec![
                safe(&show(get(file, "path"))),
                jsv::cell(get(file, "kind")),
                (if yes(get(file, "staged")) { "yes" } else { "" }).to_owned(),
                format!("+{} -{}", show(get(file, "added")), show(get(file, "removed"))),
                (if yes(get(file, "commit")) { "yes" } else { "no (outside the project's folder)" }).to_owned(),
            ]
        })
        .collect();
    lines.push(table(&["FILE", "KIND", "STAGED", "LINES", "IN A COMMIT"], &rows));
    lines.join("\n")
}

fn projects_list(context: &mut Context) -> Result<i32> {
    let list = context.call("projects.list", [])?;
    context.print_with(&list, |list| {
        let projects = items(Some(list));
        if projects.is_empty() {
            return "No projects yet. Add one with `botkins projects add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = projects
            .iter()
            .map(|p| {
                let folder = if yes(get(p, "folder")) {
                    format!("{}{}", safe(&show(get(p, "folder"))), if yes(get(p, "folderMissing")) { " (missing)" } else { "" })
                } else {
                    String::new()
                };
                vec![safe(&show(get(p, "name"))), folder, todo_count(get(p, "todos")), jsv::cell(get(p, "chats")), jsv::cell(get(p, "id"))]
            })
            .collect();
        table(&["NAME", "FOLDER", "TO-DOS", "CHATS", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn projects_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let project = context.call("projects.get", [json!(reference)])?;
    context.print_with(&project, project_text);
    Ok(Exit::OK)
}

fn projects_add(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give one folder, or none."));
    }
    let description = long_text(context, "description", "description")?;
    let mut data = Map::new();
    if let Some(folder) = context.args.first() {
        data.insert("folder".to_owned(), json!(folder));
    }
    put_texts(context, &mut data, &[("name", "name")]);
    if let Some(description) = description {
        data.insert("description".to_owned(), json!(description));
    }
    put_texts(context, &mut data, &[("color", "color")]);
    if !data.contains_key("folder") && !data.contains_key("name") {
        return Err(usage("Give a folder, or --name for a project with no folder."));
    }
    let project = context.call("projects.add", [Value::Object(data)])?;
    let name = safe(&show(get(&project, "name")));
    let text = if yes(get(&project, "created")) {
        let folder =
            if yes(get(&project, "folder")) { format!(" for the folder {}", js::quoted(&safe(&show(get(&project, "folder"))))) } else { String::new() };
        format!(
            "Added the project {name}{folder}. Open a chat in it with `botkins projects chat {} --bot <bot>`.",
            shell_word(&show(get(&project, "name")), "<the project>")
        )
    } else {
        format!("The project {name} has this folder already. Nothing was added.")
    };
    context.print(&project, text);
    Ok(Exit::OK)
}

fn projects_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project (its name or id), then give the new name."));
    }
    let project = context.call("projects.rename", [json!(context.args[0]), json!(context.args[1])])?;
    context.print(&project, format!("The project is now called {}.", safe(&show(get(&project, "name")))));
    Ok(Exit::OK)
}

fn projects_edit(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    if context.options.has("color") && context.flag("no-color") {
        return Err(usage("Give --color or --no-color, not both."));
    }
    if context.options.has("folder") && context.flag("no-folder") {
        return Err(usage("Give --folder or --no-folder, not both."));
    }
    let description = long_text(context, "description", "description")?;
    let mut patch = Map::new();
    if let Some(mode) = context.opt("mode").filter(|mode| !mode.is_empty()) {
        patch.insert("mode".to_owned(), json!(mode));
    }
    put_texts(context, &mut patch, &[("name", "name")]);
    if let Some(description) = description {
        patch.insert("description".to_owned(), json!(description));
    }
    put_texts(context, &mut patch, &[("color", "color")]);
    if context.flag("no-color") {
        patch.insert("color".to_owned(), Value::Null);
    }
    put_texts(context, &mut patch, &[("folder", "folder")]);
    if context.flag("no-folder") {
        patch.insert("folder".to_owned(), Value::Null);
    }
    if patch.is_empty() {
        return Err(usage("Give what to change: --name, --description, --color, --folder, or --no-color or --no-folder."));
    }
    let project = context.call("projects.edit", [json!(reference), Value::Object(patch)])?;
    context.print(&project, format!("Changed the project {}.", safe(&show(get(&project, "name")))));
    Ok(Exit::OK)
}

fn projects_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("projects.get", [json!(reference)])?;
    let todos = field(get(&found, "todos"), "open").map_or(0.0, js::to_number) + field(get(&found, "todos"), "done").map_or(0.0, js::to_number);
    let chats = if yes(get(&found, "chats")) { format!(" Its {} stay, with no project.", count_of(get(&found, "chats"), "chat")) } else { String::new() };
    let folder = if yes(get(&found, "folder")) {
        format!(" The folder {} and its files are not touched.", js::quoted(&safe(&show(get(&found, "folder")))))
    } else {
        String::new()
    };
    context.err(&format!(
        "This removes the project {} from Botkins, with its {} to-do{} and its list of attached artifacts.{chats}{folder}",
        safe(&show(get(&found, "name"))),
        js::number(todos),
        if todos == 1.0 { "" } else { "s" }
    ));
    if !confirm(context, "Remove the project?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("projects.remove", [get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Removed the project {}.", safe(&show(get(&gone, "name")))));
    Ok(Exit::OK)
}

fn projects_folder(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give a project, action and folder."));
    }
    let project = context.call_with("projects.folder", context.args.iter().map(|word| json!(word)).collect())?;
    context.print_with(&project, project_text);
    Ok(Exit::OK)
}

fn projects_clone(context: &mut Context) -> Result<i32> {
    let repo = one(context, "Give a GitHub repository.")?;
    let parent = context.opt("parent").map_or(Value::Null, |parent| json!(parent));
    let project = context.opt("project").map_or(Value::Null, |project| json!(project));
    let found = context.call("projects.clone", [json!(repo), parent, project])?;
    context.print_with(&found, project_text);
    Ok(Exit::OK)
}

fn folder_listing(found: &Value) -> String {
    let mut lines = vec![show(get(found, "path"))];
    lines.extend(items(get(found, "folders")).iter().map(|folder| format!("  {}", safe(&show(get(folder, "name"))))));
    if yes(get(found, "more")) {
        lines.push("  …".to_owned());
    }
    lines.join("\n")
}

fn projects_folders(context: &mut Context) -> Result<i32> {
    let found = context.call("folders.list", [context.args.first().map_or(Value::Null, |path| json!(path))])?;
    context.print_with(&found, folder_listing);
    Ok(Exit::OK)
}

fn projects_artifacts(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("projects.artifacts", [json!(reference)])?;
    context.print_with(&found, |found| {
        let list = items(get(found, "items"));
        if list.is_empty() {
            format!("No artifacts are attached to {}. Attach one with `botkins projects add-artifact`.", safe(&show(field(get(found, "project"), "name"))))
        } else {
            artifact_table(list)
        }
    });
    Ok(Exit::OK)
}

fn projects_add_artifact(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the artifact (its id or full path)."));
    }
    let found = context.call("projects.addArtifact", [json!(context.args[0]), json!(context.args[1])])?;
    let text = format!("Attached. {} has {}.", safe(&show(field(get(&found, "project"), "name"))), count(jsv::length(get(&found, "items")), "artifact"));
    context.print(&found, text);
    Ok(Exit::OK)
}

fn projects_remove_artifact(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the artifact (its id)."));
    }
    let found = context.call("projects.removeArtifact", [json!(context.args[0]), json!(context.args[1])])?;
    let text = format!("Taken off. {} has {}.", safe(&show(field(get(&found, "project"), "name"))), count(jsv::length(get(&found, "items")), "artifact"));
    context.print(&found, text);
    Ok(Exit::OK)
}

fn folder_arg(context: &Context) -> Value {
    context.opt("folder").map_or(Value::Null, |folder| json!(folder))
}

fn projects_changes(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("projects.changes", [json!(reference), folder_arg(context)])?;
    context.print_with(&found, changes_text);
    Ok(Exit::OK)
}

fn projects_diff(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the file (its path in the repository)."));
    }
    let found = context.call("projects.diff", [json!(context.args[0]), json!(context.args[1]), folder_arg(context)])?;
    let terminal = context.stdout.is_tty();
    context.print_with(&found, |done| {
        let raw = show(get(done, "text"));
        let text = if terminal { safe_lines(&raw) } else { raw };
        let text = text.strip_suffix('\n').unwrap_or(&text).to_owned();
        let body = if text.is_empty() { format!("No changes in {}.", safe(&show(get(done, "file")))) } else { text };
        format!("{body}{}", if yes(get(done, "truncated")) { "\n(The diff is longer. This is its beginning.)" } else { "" })
    });
    Ok(Exit::OK)
}

fn projects_commit(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let message = commit_message(context)?;
    let changes = context.call("projects.changes", [json!(reference), folder_arg(context)])?;
    let project = safe(&show(field(get(&changes, "project"), "name")));
    if !yes(get(&changes, "repo")) {
        return Err(CliError::new(format!("The folder of {project} is not a git repository, so there is nothing to commit.")));
    }
    let files: Vec<&Value> = items(get(&changes, "files")).iter().filter(|file| yes(get(file, "commit"))).collect();
    if files.is_empty() {
        return Err(CliError::new(format!("There is nothing to commit in {project}.")));
    }
    let mut lines = vec![
        format!(
            "This makes a git commit in the folder of {project}, {}, on the branch {}.",
            js::quoted(&safe(&show(get(&changes, "folder")))),
            safe(&show(get(&changes, "branch")))
        ),
        format!("Git hooks do not run. The files that go into it ({}):", files.len()),
    ];
    for file in &files {
        let kind = show(get(file, "kind"));
        let pad = " ".repeat(9usize.saturating_sub(js::len(&kind)));
        lines.push(format!("  {kind}{pad} {}{}", safe(&show(get(file, "path"))), if yes(get(file, "staged")) { "  (staged)" } else { "" }));
    }
    let first = message.split('\n').next().unwrap_or_default();
    lines.push(format!("Message: {}{}", safe(first), if message.contains('\n') { " …" } else { "" }));
    context.err(&lines.join("\n"));
    if !confirm(context, "Commit these files?")? {
        return Ok(Exit::FAILED);
    }
    let paths: Vec<Value> = files.iter().map(|file| get(file, "path").cloned().unwrap_or(Value::Null)).collect();
    let done = context.call(
        "projects.commit",
        [
            field(get(&changes, "project"), "id").cloned().unwrap_or(Value::Null),
            json!(message),
            Value::Array(paths),
            get(&changes, "folder").cloned().unwrap_or(Value::Null),
        ],
    )?;
    context
        .print(&done, format!("Committed {} in {}: {}.", show(get(&done, "commit")), safe(&show(get(&done, "name"))), count_of(get(&done, "files"), "file")));
    Ok(Exit::OK)
}

fn projects_talk(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the project (its name or id)."));
    }
    let reference = context.args[0].clone();
    let words: Vec<String> = context.args[1..].to_vec();
    let mut options = Map::new();
    for name in ["bot", "model"] {
        if let Some(value) = context.opt(name).filter(|value| !value.is_empty()) {
            options.insert(name.to_owned(), json!(value));
        }
    }
    if !words.is_empty() {
        options.insert("message".to_owned(), json!(words.join(" ")));
    }
    if context.flag("no-identity") {
        options.insert("noIdentity".to_owned(), json!(true));
    }
    let talked = context.call("projects.talk", [json!(reference), Value::Object(options)])?;
    let lead = if words.is_empty() {
        "The chat of ".to_owned()
    } else {
        let agent = field(get(&talked, "agent"), "name").filter(|name| !name.is_null()).map_or_else(|| "the agent".to_owned(), |name| show(Some(name)));
        format!("Sent to {} in the chat of ", safe(&agent))
    };
    context.print(&talked, format!("{lead}{}: {}.", safe(&show(field(get(&talked, "project"), "name"))), show(get(&talked, "chatId"))));
    Ok(Exit::OK)
}

fn projects_coordinator(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let has = |name: &str| context.options.has(name);
    if context.flag("clear") && (has("bot") || has("model") || has("thinking")) {
        return Err(usage("Give --clear alone, or --bot with its options."));
    }
    if !has("bot") && (has("model") || has("thinking")) {
        return Err(usage("Name the bot with --bot too."));
    }
    let mut routing = Map::new();
    for (option, key) in [("decision", "decision"), ("sensitivity", "sensitivity"), ("gate-wakes", "gateWakes")] {
        if let Some(value) = context.opt(option) {
            routing.insert(key.to_owned(), json!(value));
        }
    }
    if context.flag("clear") && !routing.is_empty() {
        return Err(usage("Give --clear alone."));
    }
    let options = if context.flag("clear") {
        json!({ "clear": true })
    } else if has("bot") || !routing.is_empty() {
        let mut options = Map::new();
        put_texts(context, &mut options, &[("bot", "bot"), ("model", "model"), ("thinking", "thinking")]);
        options.extend(routing);
        Value::Object(options)
    } else {
        Value::Null
    };
    let result = context.call("projects.coordinator", [json!(reference), options])?;
    context.print_with(&result, |r| {
        let project = safe(&show(field(get(r, "project"), "name")));
        let Some(coordinator) = get(r, "coordinator").filter(|coordinator| yes(Some(coordinator))) else {
            return format!(
                "{project} has no coordinator. Set one with `botkins projects coordinator {} --bot <bot>`.",
                shell_word(&show(field(get(r, "project"), "name")), "<the project>")
            );
        };
        let bot = field(get(coordinator, "bot"), "name").filter(|name| !name.is_null()).or(field(get(coordinator, "bot"), "id"));
        let routed = match get(coordinator, "routing").filter(|routing| yes(Some(routing))) {
            None => String::new(),
            Some(x) => {
                let model = match get(x, "model") {
                    Some(Value::String(text)) if text == "off" => "routing off".to_owned(),
                    Some(model) if yes(Some(model)) => {
                        format!("routes with {}", safe(&format!("{}/{}", show(get(model, "provider")), show(get(model, "model")))))
                    }
                    _ => "routes with the Decision model".to_owned(),
                };
                format!(
                    " It {model}{}{}.",
                    if yes(get(x, "sensitivity")) { format!(", {}", show(get(x, "sensitivity"))) } else { String::new() },
                    if yes(get(x, "gateWakes")) { ", and gates result-card wakes" } else { "" }
                )
            }
        };
        format!(
            "{} coordinates {project}{}{}.{routed}",
            safe(&show(bot)),
            if yes(get(coordinator, "model")) { format!(", on {}", safe(&show(get(coordinator, "model")))) } else { String::new() },
            if yes(get(coordinator, "thinking")) { format!(", thinking {}", show(get(coordinator, "thinking"))) } else { String::new() }
        )
    });
    Ok(Exit::OK)
}

fn percent(value: Option<&Value>) -> String {
    js::number(js::round(js::to_number(value.unwrap_or(&Value::Null)) * 100.0))
}

fn projects_route(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Give the project and a sample message."));
    }
    let reference = context.args[0].clone();
    let message = context.args[1..].join(" ");
    let decision = context.opt("decision").map_or(Value::Null, |decision| json!(decision));
    let r = context.call("projects.route", [json!(reference), json!(message), decision])?;
    context.print_with(&r, |x| {
        let options = items(get(x, "options"));
        let chosen = options.iter().find(|option| get(option, "botId") == get(x, "botId")).and_then(|option| get(option, "probability"));
        let cost = get(x, "cost").map(js::to_number).filter(|cost| cost.is_finite()).map_or_else(String::new, |cost| format!(" · ${}", js::fixed(cost, 6)));
        let who = if yes(get(x, "specialist")) { String::new() } else { format!(" (coordinator: {})", show(get(x, "reason"))) };
        let rows: Vec<Vec<String>> = options
            .iter()
            .map(|o| {
                vec![
                    format!("{}{}", safe(&show(get(o, "name"))), if yes(get(o, "coordinator")) { " (coordinator)" } else { "" }),
                    format!("{}%", show(get(o, "percent"))),
                ]
            })
            .collect();
        [
            format!(
                "Routed to {}{who} · {} · {}% · {} ms{cost}",
                safe(&show(get(x, "bot"))),
                safe(&show(get(x, "model"))),
                percent(Some(chosen.unwrap_or(&json!(0)))),
                show(get(x, "latencyMs"))
            ),
            format!("Needs planning: {}%. Threshold: {}%.", percent(get(x, "planning")), percent(get(x, "threshold"))),
            table(&["BOT", "PROBABILITY"], &rows),
        ]
        .join("\n")
    });
    Ok(Exit::OK)
}

fn projects_pipeline(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() || context.args.len() > 2 {
        return Err(usage("Give the project, and a pipeline to set (or none)."));
    }
    let args: Vec<Value> = context.args.iter().map(|word| json!(word)).collect();
    let r = context.call_with("projects.pipeline", args)?;
    context.print_with(&r, |x| {
        let project = safe(&show(field(get(x, "project"), "name")));
        match get(x, "pipeline").filter(|pipeline| yes(Some(pipeline))) {
            Some(pipeline) => format!(
                "{project} uses the {} pipeline: {}.",
                safe(&show(get(pipeline, "name"))),
                items(get(pipeline, "stages")).iter().map(|stage| safe(&show(Some(stage)))).collect::<Vec<_>>().join(" → ")
            ),
            None => format!("{project} has no default pipeline: its tasks use the plain lanes."),
        }
    });
    Ok(Exit::OK)
}

fn projects_ship_bypass(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() || context.args.len() > 2 {
        return Err(usage("Give the project, and on or off to change it."));
    }
    let state = context.args.get(1).map(|state| state.to_lowercase());
    if let Some(state) = &state
        && !["on", "off"].contains(&state.as_str())
    {
        return Err(usage("Use on or off."));
    }
    let mut args = vec![json!(context.args[0])];
    args.extend(state.map(|state| json!(state)));
    let r = context.call_with("projects.shipBypass", args)?;
    context.print_with(&r, |x| {
        let project = safe(&show(field(get(x, "project"), "name")));
        if yes(get(x, "shipBypassRules")) {
            format!("{project} allows Ship to bypass branch rulesets after required checks pass.")
        } else {
            format!("{project} blocks when branch rules refuse a Ship merge (default).")
        }
    });
    Ok(Exit::OK)
}

fn projects_brief(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let text = long_text(context, "text", "brief")?;
    if context.flag("clear") && text.is_some() {
        return Err(usage("Give --clear or a new text, not both."));
    }
    let options = if context.flag("clear") { Some(json!({ "text": "" })) } else { text.map(|text| json!({ "text": text })) };
    let set = options.is_some();
    let b = context.call("projects.brief", [json!(reference), options.unwrap_or(Value::Null)])?;
    context.print_with(&b, |b| {
        let project = safe(&show(field(get(b, "project"), "name")));
        if set {
            return if yes(get(b, "text")) { format!("Saved the Brief of {project}.") } else { format!("The Brief of {project} is empty now.") };
        }
        if yes(get(b, "text")) {
            let updated =
                if yes(get(b, "updatedAt")) { format!("\n\n(updated {})", ago_now(get(b, "updatedAt").unwrap_or(&Value::Null))) } else { String::new() };
            format!("{}{updated}", safe_lines(&show(get(b, "text"))))
        } else {
            format!("{project} has no Brief yet.")
        }
    });
    Ok(Exit::OK)
}

fn projects_thread_status(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let r = context.call("projects.threadStatus", [json!(reference)])?;
    context.print_with(&r, |r| {
        let threads = items(get(r, "threads"));
        let tasks = items(get(r, "tasks"));
        let first = if threads.is_empty() {
            "No threads yet.".to_owned()
        } else {
            let rows: Vec<Vec<String>> = threads
                .iter()
                .map(|t| {
                    vec![
                        safe(&show_or(get(t, "title"), "")),
                        safe(&show_or(get(t, "bot"), "")),
                        format!("{}{}", jsv::cell(get(t, "kind")), if get(t, "startedBy") == Some(&json!("coordinator")) { " (coordinator)" } else { "" }),
                        jsv::cell(get(t, "state")),
                        safe(&show_or(get(t, "branch"), "")),
                        jsv::cell(get(t, "chatId")),
                    ]
                })
                .collect();
            table(&["THREAD", "BOT", "KIND", "STATE", "BRANCH", "ID"], &rows)
        };
        let second = if tasks.is_empty() {
            "No tasks yet.".to_owned()
        } else {
            let rows: Vec<Vec<String>> = tasks
                .iter()
                .map(|t| {
                    vec![
                        safe(&show(get(t, "title"))),
                        jsv::cell(get(t, "kind")),
                        jsv::cell(get(t, "status")),
                        safe(&show_or(get(t, "bot"), "")),
                        jsv::cell(get(t, "id")),
                    ]
                })
                .collect();
            table(&["TASK", "KIND", "STATUS", "BOT", "ID"], &rows)
        };
        format!("{first}\n\n{second}")
    });
    Ok(Exit::OK)
}

fn projects_thread_start(context: &mut Context) -> Result<i32> {
    let Some(reference) = context.args.first().cloned() else {
        return Err(usage("Name the project (its name or id)."));
    };
    let words: Vec<String> = context.args[1..].to_vec();
    let Some(bot) = context.opt("bot").filter(|bot| !bot.is_empty()).map(str::to_owned) else {
        return Err(usage("Name the bot with --bot <bot>."));
    };
    if !words.is_empty() && context.options.has("file") {
        return Err(usage("Give the prompt as words or with --file, not both."));
    }
    let prompt = match context.opt("file").map(str::to_owned) {
        Some(file) => text_from(context, &file, "prompt file")?,
        None => words.join(" "),
    };
    if js::trim(&prompt).is_empty() {
        return Err(usage("Give the prompt."));
    }
    let mut options = Map::new();
    options.insert("bot".to_owned(), json!(bot));
    options.insert("prompt".to_owned(), json!(prompt));
    put_texts(context, &mut options, &[("where", "where"), ("title", "title")]);
    if context.flag("no-identity") {
        options.insert("noIdentity".to_owned(), json!(true));
    }
    let r = context.call("projects.threadStart", [json!(reference), Value::Object(options)])?;
    let branch = if yes(get(&r, "branch")) { format!(" on {}", safe(&show(get(&r, "branch")))) } else { String::new() };
    context.print(
        &r,
        format!(
            "Started a thread for {} in {}{branch}: {}.",
            safe(&show(field(get(&r, "bot"), "name"))),
            safe(&show(field(get(&r, "project"), "name"))),
            show(get(&r, "chatId"))
        ),
    );
    Ok(Exit::OK)
}

fn projects_chat(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let bots: Vec<String> = context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect();
    if bots.is_empty() {
        return Err(usage("Name a bot with --bot <bot>."));
    }
    let mut options = Map::new();
    options.insert("bots".to_owned(), json!(bots));
    if let Some(folder) = context.opt("folder").filter(|folder| !folder.is_empty()) {
        options.insert("folder".to_owned(), json!(folder));
    }
    if let Some(mode) = context.opt("mode") {
        options.insert("mode".to_owned(), json!(mode));
    }
    let mode = match context.opt("mode") {
        Some(mode) => mode.to_owned(),
        None => show(get(&context.call("projects.get", [json!(reference)])?, "mode")),
    };
    if mode == "yolo" {
        // What the mode gives is shown first, with --yes and with --json too: the caller's own record has it.
        let found = context.call("projects.get", [json!(reference)])?;
        let mut entries: Vec<Value> = Vec::new();
        for name in &bots {
            entries.push(context.call("bots.get", [json!(name)])?);
        }
        let mut names: Vec<String> = Vec::new();
        let mut seen: Vec<String> = Vec::new();
        for entry in &entries {
            let id = show(get(entry, "id"));
            if !seen.contains(&id) {
                seen.push(id);
                names.push(safe(&show(get(entry, "name"))));
            }
        }
        let folder = if yes(get(&found, "folder")) {
            let shown = options.get("folder").map_or_else(|| show(get(&found, "folder")), |folder| show(Some(folder)));
            format!(", folder {}", js::quoted(&safe(&shown)))
        } else {
            ", with no folder (a project with no folder opens its chats in the mode default)".to_owned()
        };
        context.err(
            &[
                "This opens a chat in the mode yolo.".to_owned(),
                format!("Project: {}{folder}.", safe(&show(get(&found, "name")))),
                format!("{}{}.", if names.len() == 1 { "Bot: " } else { "Bots: " }, names.join(", ")),
                "Each request of the bot in this chat gets a yes with no question, but for one that leaves the sandbox.".to_owned(),
            ]
            .join("\n"),
        );
        if !confirm(context, "Open the chat in the mode yolo?")? {
            return Ok(Exit::FAILED);
        }
        options.insert("agreed".to_owned(), json!(true));
    }
    let opened = context.call("projects.chat", [json!(reference), Value::Object(options)])?;
    context.print_with(&opened, |chat| {
        let bots = items(get(chat, "bots"));
        let first = show(bots.first().and_then(|bot| get(bot, "name")));
        let names = bots.iter().map(|entry| safe(&show(get(entry, "name")))).collect::<Vec<_>>().join(", ");
        let folder =
            if yes(get(chat, "folder")) { format!(". Its tools work in the folder {}", js::quoted(&safe(&show(get(chat, "folder"))))) } else { String::new() };
        [
            format!(
                "Opened the chat {} in {} with {names}. Mode: {}{folder}.",
                show(get(chat, "chatId")),
                safe(&show(field(get(chat, "project"), "name"))),
                show(get(chat, "mode"))
            ),
            "Nothing is sent yet. To send the first message, which starts a turn of the model, run:".to_owned(),
            format!("  botkins chat {} --chat {} -m <message>", shell_word(&first, "<the bot>"), show(get(chat, "chatId"))),
        ]
        .join("\n")
    });
    Ok(Exit::OK)
}

fn todos_list(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("todos.list", [json!(reference)])?;
    context.print_with(&found, |found| {
        let todos = items(get(found, "todos"));
        if todos.is_empty() {
            format!("No to-dos in {}. Add one with `botkins todos add`.", safe(&show(field(get(found, "project"), "name"))))
        } else {
            todo_table(todos)
        }
    });
    Ok(Exit::OK)
}

fn todos_add(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the project (its name or id), then give the to-do."));
    }
    let words = words_or_file(context, 1, "to-do")?;
    if words.is_empty() {
        return Err(usage("Give the to-do's words, or --file <path>."));
    }
    let done = context.call("todos.add", [json!(context.args[0]), json!(words)])?;
    context.print(&done, format!("Added to-do {} to {}.", show(field(get(&done, "todo"), "position")), safe(&show(field(get(&done, "project"), "name")))));
    Ok(Exit::OK)
}

fn todos_edit(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Name the project, then the to-do (its id, its words or its number)."));
    }
    if context.flag("done") && context.flag("open") {
        return Err(usage("Give --done or --open, not both."));
    }
    let words = words_or_file(context, 2, "to-do")?;
    let mut patch = Map::new();
    if !words.is_empty() {
        patch.insert("text".to_owned(), json!(words));
    }
    if context.flag("done") {
        patch.insert("done".to_owned(), json!(true));
    }
    if context.flag("open") {
        patch.insert("done".to_owned(), json!(false));
    }
    if patch.is_empty() {
        return Err(usage("Give the new words, --done or --open."));
    }
    let done = context.call("todos.edit", [json!(context.args[0]), json!(context.args[1]), Value::Object(patch)])?;
    context.print(&done, format!("Changed to-do {} of {}.", show(field(get(&done, "todo"), "position")), safe(&show(field(get(&done, "project"), "name")))));
    Ok(Exit::OK)
}

fn todo_mark(context: &mut Context, finished: bool) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the to-do (its id, its words or its number)."));
    }
    let done = context.call("todos.edit", [json!(context.args[0]), json!(context.args[1]), json!({ "done": finished })])?;
    let text = format!(
        "To-do {} of {} is {}.",
        show(field(get(&done, "todo"), "position")),
        safe(&show(field(get(&done, "project"), "name"))),
        if finished { "done" } else { "open again" }
    );
    context.print(&done, text);
    Ok(Exit::OK)
}

fn todos_done(context: &mut Context) -> Result<i32> {
    todo_mark(context, true)
}

fn todos_reopen(context: &mut Context) -> Result<i32> {
    todo_mark(context, false)
}

fn todos_move(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the to-do (its id, its words or its number)."));
    }
    if context.flag("up") == context.flag("down") {
        return Err(usage("Give --up or --down."));
    }
    let done = context.call("todos.move", [json!(context.args[0]), json!(context.args[1]), json!(if context.flag("up") { -1 } else { 1 })])?;
    context.print_with(&done, |done| todo_table(items(get(done, "todos"))));
    Ok(Exit::OK)
}

fn todos_remove(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the project, then the to-do (its id, its words or its number)."));
    }
    let found = context.call("todos.get", [json!(context.args[0]), json!(context.args[1])])?;
    context.err(&format!(
        "This deletes the to-do {} from {}.",
        js::quoted(&safe(&show(field(get(&found, "todo"), "text")))),
        safe(&show(field(get(&found, "project"), "name")))
    ));
    if !confirm(context, "Delete it?")? {
        return Ok(Exit::FAILED);
    }
    let done = context.call(
        "todos.remove",
        [field(get(&found, "project"), "id").cloned().unwrap_or(Value::Null), field(get(&found, "todo"), "id").cloned().unwrap_or(Value::Null)],
    )?;
    context.print(&done, format!("Deleted the to-do from {}.", safe(&show(field(get(&done, "project"), "name")))));
    Ok(Exit::OK)
}

/// A sentence for a Ready task that waits on others, or "".
fn waits(t: &Value) -> String {
    if jsv::length(get(t, "waitingOn")) == 0 {
        return String::new();
    }
    let names = items(get(t, "waitingOn")).iter().map(|other| safe(&show(get(other, "title")))).collect::<Vec<_>>().join(", ");
    format!(" It waits on {names}, and starts once {} Done.", if jsv::length(get(t, "waitingOn")) > 1 { "they are" } else { "it is" })
}

/// `Date.parse(text)` as a time for `ago`: a text that isn't a date is no time at all.
fn parsed_time(value: Option<&Value>) -> Value {
    match value {
        Some(Value::String(text)) => bk_base::time::parse(text).map_or(Value::Null, |ms| json!(ms)),
        _ => Value::Null,
    }
}

fn task_text(t: &Value) -> String {
    let mut lines: Vec<String> = Vec::new();
    lines.push(format!("{}{}   {}", if get(t, "kind") == Some(&json!("epic")) { "[EPIC] " } else { "" }, safe(&show(get(t, "title"))), show(get(t, "id"))));
    let bot = if yes(get(t, "bot")) {
        safe(&show(get(t, "bot")))
    } else if field(get(t, "assignee"), "kind") == Some(&json!("person")) {
        format!("{} (person)", safe(&show(field(get(t, "assignee"), "name"))))
    } else {
        "none".to_owned()
    };
    lines.push(format!(
        "Status: {}{}. Priority: {}. Bot: {bot}{}. Added by: {}{}.",
        show(get(t, "status")),
        if yes(get(t, "reviewer")) { format!(" (reviewing: {})", safe(&show(get(t, "reviewer")))) } else { String::new() },
        show(get(t, "priority")),
        if yes(get(t, "orchestrator")) { format!(". Orchestrator: {}", safe(&show(get(t, "orchestrator")))) } else { String::new() },
        safe(&show(get(t, "createdBy"))),
        if yes(get(t, "review")) { format!(". Review: {}", show(get(t, "review"))) } else { String::new() }
    ));
    let reviewers = items(get(t, "reviewers"));
    let owner_only = reviewers.len() == 1
        && get(&reviewers[0], "kind") == Some(&json!("person"))
        && get(&reviewers[0], "id") == Some(&json!("owner"))
        && !yes(get(t, "reviewRule"));
    if !reviewers.is_empty() && !owner_only {
        lines.push(format!(
            "Reviewers ({}): {}",
            show_or(get(t, "reviewRule").filter(|rule| !rule.is_null()), "all"),
            reviewers.iter().map(|r| format!("{} ({})", safe(&show(get(r, "name"))), show(get(r, "kind")))).collect::<Vec<_>>().join(", ")
        ));
    }
    if yes(get(t, "targetDate")) {
        lines.push(format!("Target date: {}", safe(&show(get(t, "targetDate")))));
    }
    if let Some(progress) = get(t, "progress").filter(|progress| yes(Some(progress))) {
        let part = |key: &str, label: &str| if yes(get(progress, key)) { format!(", {} {label}", show(get(progress, key))) } else { String::new() };
        lines.push(format!(
            "Progress: {}/{} done{}{}{}.",
            show(get(progress, "done")),
            show(get(progress, "total")),
            part("review", "in review"),
            part("working", "working"),
            part("blocked", "blocked")
        ));
    }
    if yes(get(t, "project")) {
        lines.push(format!("Project: {}", safe(&show(field(get(t, "project"), "name")))));
    }
    if let Some(pipeline) = get(t, "pipeline").filter(|pipeline| yes(Some(pipeline))) {
        let name = get(pipeline, "name").filter(|name| !name.is_null()).or(get(pipeline, "id"));
        let gate = match get(t, "gate").filter(|gate| yes(Some(gate))) {
            Some(gate) => format!(". Waiting on: {}", items(get(gate, "waitingOn")).iter().map(|a| safe(&show(get(a, "name")))).collect::<Vec<_>>().join(", ")),
            None => String::new(),
        };
        lines.push(format!(
            "Pipeline: {}{}{gate}{}",
            safe(&show(name)),
            if yes(get(t, "stage")) { format!(". Stage: {}", safe(&show(field(get(t, "stage"), "name")))) } else { String::new() },
            if yes(get(t, "branch")) { format!(". Branch: {}", safe(&show(get(t, "branch")))) } else { String::new() }
        ));
    }
    if let Some(Value::Bool(bypass)) = get(t, "shipBypassRules") {
        lines.push(format!("Ship merge rules: {}", if *bypass { "bypass rules" } else { "require rules" }));
    }
    if jsv::length(get(t, "stageHistory")) > 0 {
        let stages = items(get(t, "stageHistory"))
            .iter()
            .map(|h| {
                let outcome = if yes(get(h, "outcome")) { format!(" ({})", show(get(h, "outcome")).replacen('_', " ", 1)) } else { " (now)".to_owned() };
                format!("{}{outcome}", safe(&show(get(h, "name"))))
            })
            .collect::<Vec<_>>()
            .join(" → ");
        lines.push(format!("Stages: {stages}"));
    }
    if yes(get(t, "parent")) {
        lines.push(format!("Part of: {} ({})", safe(&show(field(get(t, "parent"), "title"))), show(field(get(t, "parent"), "status"))));
    }
    if jsv::length(get(t, "dependsOn")) > 0 {
        let names = items(get(t, "dependsOn"))
            .iter()
            .map(|other| format!("{} ({})", safe(&show(get(other, "title"))), show(get(other, "status"))))
            .collect::<Vec<_>>()
            .join(", ");
        lines.push(format!("Waits on: {names}{}", if jsv::length(get(t, "waitingOn")) > 0 { "" } else { ". All of them are finished." }));
    }
    if jsv::length(get(t, "subtasks")) > 0 {
        lines.push(format!(
            "Parts: {}",
            items(get(t, "subtasks"))
                .iter()
                .map(|other| format!("{} ({})", safe(&show(get(other, "title"))), show(get(other, "status"))))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    for (key, label) in [("problem", "Problem"), ("details", "Details")] {
        if yes(get(t, key)) {
            lines.push(format!("{label}: {}", safe_lines(&show(get(t, key)))));
        }
    }
    if jsv::length(get(t, "attachments")) > 0 {
        lines.push(format!(
            "Attachments: {}",
            items(get(t, "attachments"))
                .iter()
                .map(|file| format!("{} ({})", safe(&show(get(file, "name"))), safe(&show(get(file, "path")))))
                .collect::<Vec<_>>()
                .join(", ")
        ));
    }
    if yes(get(t, "result")) {
        lines.push(format!("Result: {}", safe_lines(&show(get(t, "result")))));
    }
    for (key, label) in [("chatId", "Chat"), ("orchestrationChatId", "Orchestration chat"), ("reviewChatId", "Review chat")] {
        if yes(get(t, key)) {
            lines.push(format!("{label}: {}", show(get(t, key))));
        }
    }
    let last = |list: &[Value]| list[list.len().saturating_sub(10)..].to_vec();
    if jsv::length(get(t, "updates")) > 0 {
        lines.push("Updates:".to_owned());
        for u in last(items(get(t, "updates"))) {
            let note = if yes(get(&u, "deliveryNote")) {
                format!(" ({})", safe(&show(get(&u, "deliveryNote"))))
            } else if yes(get(&u, "delivery")) {
                format!(" ({})", show(get(&u, "delivery")))
            } else {
                String::new()
            };
            let by = get(&u, "byName").filter(|name| !name.is_null()).or(get(&u, "by"));
            lines.push(format!("  [{}] {}: {}{note}", safe(&show(get(&u, "kind"))), safe(&show(by)), safe(&show(get(&u, "text")))));
        }
    }
    if jsv::length(get(t, "history")) > 0 {
        lines.push("History:".to_owned());
        for h in last(items(get(t, "history"))) {
            let by = get(&h, "byName").filter(|name| !name.is_null()).or(get(&h, "by"));
            let note = if yes(get(&h, "note")) { format!(": {}", safe(&show(get(&h, "note")))) } else { String::new() };
            lines.push(format!("  {} → {} ({}){note}", show(get(&h, "from")), show(get(&h, "to")), safe(&show(by))));
        }
    }
    lines.join("\n")
}

fn note_line(n: &Value) -> String {
    let topic = if yes(get(n, "topic")) { format!(" · {}", safe(&show(get(n, "topic")))) } else { String::new() };
    let resolved = match get(n, "resolved").filter(|resolved| yes(Some(resolved))) {
        Some(resolved) => format!(
            ". Resolved by {}{}",
            safe(&show(get(resolved, "by"))),
            if yes(get(resolved, "reason")) { format!(": {}", safe(&show(get(resolved, "reason")))) } else { String::new() }
        ),
        None => String::new(),
    };
    format!(
        "[{}{topic}] {}\n    {}, {}{}{}{}{resolved}   {}",
        show(get(n, "kind")),
        safe(&show(get(n, "text"))),
        safe(&show(get(n, "by"))),
        ago_now(&parsed_time(get(n, "at"))),
        if yes(get(n, "unattended")) { ", with nobody watching" } else { "" },
        if yes(get(n, "task")) { format!(", on {}", safe(&show(field(get(n, "task"), "title")))) } else { String::new() },
        if yes(get(n, "project")) { format!(", in {}", safe(&show(get(n, "project")))) } else { String::new() },
        show(get(n, "id"))
    )
}

/// A project's notebook as the terminal shows it: its notes in the order the view gives, then its wiki pages, then where it goes on.
fn notebook_text(page: &Value, view: Option<&str>) -> String {
    let notes = items(get(page, "notes"));
    let mut lines: Vec<String> = if notes.is_empty() {
        vec![
            (if view == Some("wiki") {
                "No notes suggested for the wiki."
            } else {
                "No notes. Bots leave them with note_add; add one with `botkins notes add`."
            })
            .to_owned(),
        ]
    } else {
        notes.iter().map(note_line).collect()
    };
    if let Some(pages) = get(page, "pages").filter(|pages| yes(Some(pages))) {
        lines.push(String::new());
        lines.push((if jsv::length(Some(pages)) > 0 { "Wiki pages:" } else { "No wiki pages for this project." }).to_owned());
        for p in items(Some(pages)) {
            let summary = if yes(get(p, "summary")) { format!("\n    {}", safe(&show(get(p, "summary")))) } else { String::new() };
            lines.push(format!("  {}   {}{summary}", safe(&show(get(p, "title"))), safe(&show(get(p, "path")))));
        }
    }
    if yes(get(page, "next")) {
        lines.push(String::new());
        lines.push(format!("More: --cursor {}", show(get(page, "next"))));
    }
    lines.join("\n")
}

fn job_state(job: &Value) -> String {
    if yes(get(job, "working")) {
        "working".to_owned()
    } else if get(job, "setup") == Some(&json!("failed")) {
        "setup failed".to_owned()
    } else if get(job, "state") == Some(&json!("brought-in")) {
        "brought in".to_owned()
    } else {
        show(get(job, "state"))
    }
}

fn setup_text(found: &Value) -> String {
    let name = safe(&show(field(get(found, "project"), "name")));
    if !yes(get(found, "repo")) {
        return format!("The folder of {name} is not a git repository: its jobs work in your checkout (--checkout).");
    }
    let base = if yes(get(found, "base")) { safe(&show(get(found, "base"))) } else { "a detached HEAD".to_owned() };
    let short = if yes(get(found, "short")) { show(get(found, "short")) } else { "no commit".to_owned() };
    let changed =
        if yes(get(found, "changed")) { format!(" ({} not committed: --carry takes them)", count_of(get(found, "changed"), "file")) } else { String::new() };
    let mut lines = vec![
        format!("{name}: {}", js::quoted(&safe(&show(get(found, "root"))))),
        format!("New worktrees start from {base} at {short}{changed}."),
        format!("Branches: {}.", safe(&show(get(found, "branch")))),
    ];
    let setup = items(get(found, "setup"));
    if yes(get(found, "error")) {
        lines.push(format!("Setup: {}", safe(&show(get(found, "error")))));
    } else {
        if setup.is_empty() {
            lines.push(format!("No setup commands{}", if yes(get(found, "file")) { "." } else { " (none in .botkins/worktrees.json)." }));
        } else {
            lines.push(format!("Setup ({}):", if yes(get(found, "approved")) { "allowed" } else { "not allowed yet: `botkins jobs allow-setup`" }));
        }
        lines.extend(setup.iter().map(|line| format!("  $ {}", safe(&show(Some(line))))));
    }
    lines.join("\n")
}

/// A yes that only a person at a terminal gives: --yes doesn't, so a bot's shell can't say yes for them. For what runs
/// outside any sandbox or changes the person's checkout. With no terminal: do it in the app.
fn person_confirm(context: &mut Context, question: &str, place: &str) -> Result<bool> {
    if !context.stdin.is_tty() || context.json {
        return Err(CliError::new(format!("This needs a yes from you at a terminal, and --yes doesn't give it. {place}")));
    }
    let answer = ask(context, &format!("{question} [y/N] "), false)?;
    let answer = js::trim(&answer).to_lowercase();
    Ok(answer == "y" || answer == "yes")
}

/// Shows a repository's setup commands and asks the person at a terminal; then allows them. False when they said no.
fn allow_setup(context: &mut Context, found: &Value) -> Result<bool> {
    let name = safe(&show(field(get(found, "project"), "name")));
    if !yes(get(found, "repo")) {
        return Err(CliError::new(format!("The folder of {name} is not a git repository.")));
    }
    if yes(get(found, "error")) {
        return Err(CliError::new(safe(&show(get(found, "error")))));
    }
    let setup = items(get(found, "setup"));
    if setup.is_empty() || yes(get(found, "approved")) {
        return Ok(true);
    }
    let mut lines = vec![format!(
        "Each new worktree of {name} runs these commands from .botkins/worktrees.json, on this computer, as the user that runs Botkins, outside any sandbox:"
    )];
    lines.extend(setup.iter().map(|line| format!("  $ {}", safe(&show(Some(line))))));
    context.err(&lines.join("\n"));
    if !person_confirm(context, "Allow them?", "Run `botkins jobs allow-setup` at a terminal, or allow the setup on the project's Jobs page in the app.")? {
        return Ok(false);
    }
    context.call(
        "jobs.allowSetup",
        [
            field(get(found, "project"), "id").cloned().unwrap_or(Value::Null),
            get(found, "hash").cloned().unwrap_or(Value::Null),
            get(found, "folder").cloned().unwrap_or(Value::Null),
            json!({ "agreed": true }),
        ],
    )?;
    Ok(true)
}

fn file_line(file: &Value) -> String {
    format!(
        "  {}{}",
        safe(&show(get(file, "path"))),
        if yes(get(file, "new")) { "  (new)".to_owned() } else { format!("  +{} -{}", show(get(file, "added")), show(get(file, "removed"))) }
    )
}

fn status_text(found: &Value) -> String {
    let job = get(found, "job").cloned().unwrap_or(Value::Null);
    let mut head = format!(
        "{}   {}\nBot: {}. State: {}.{}",
        safe(&show(get(&job, "title"))),
        show(get(&job, "id")),
        if yes(get(&job, "bot")) { safe(&show(get(&job, "bot"))) } else { "none".to_owned() },
        job_state(&job),
        if yes(get(&job, "setupError")) { format!("\nSetup: {}", safe_lines(&show(get(&job, "setupError")))) } else { String::new() }
    );
    if get(found, "where") != Some(&json!("worktree")) || !yes(get(found, "branch")) {
        head.push('\n');
        head.push_str(&safe(&show(get(found, "reason"))));
        return head;
    }
    let files = items(get(found, "files"));
    let mut lines = vec![
        head,
        format!(
            "Branch {} from {} ({}): {} ahead, {} behind{}.",
            safe(&show(get(found, "branch"))),
            safe(&show(get(found, "base"))),
            show(get(found, "baseSha")),
            show(get(found, "ahead")),
            show(get(found, "behind")),
            if yes(get(found, "uncommitted")) { format!(", {} not committed", count_of(get(found, "uncommitted"), "file")) } else { String::new() }
        ),
        if files.is_empty() {
            "No changes yet.".to_owned()
        } else {
            format!("{}, +{} -{}:", count(files.len(), "changed file"), show(get(found, "added")), show(get(found, "removed")))
        },
    ];
    lines.extend(files.iter().take(40).map(file_line));
    if jsv::length(get(found, "conflicts")) > 0 {
        lines.push(format!("Clashes with {} in:", safe(&show(get(found, "base")))));
        lines.extend(items(get(found, "conflicts")).iter().map(|path| format!("  {}", safe(&show(Some(path))))));
    }
    lines.push(if yes(get(found, "canBringIn")) {
        format!("Ready to bring in: `botkins jobs bring-in {}`.", show(get(&job, "id")))
    } else if yes(get(found, "reason")) {
        safe(&show(get(found, "reason")))
    } else {
        String::new()
    });
    lines.into_iter().filter(|line| !line.is_empty()).collect::<Vec<_>>().join("\n")
}

fn actor_row(t: &Value) -> String {
    if yes(get(t, "assignee")) { safe(&show(field(get(t, "assignee"), "name"))) } else { "none".to_owned() }
}

fn tasks_list(context: &mut Context) -> Result<i32> {
    let mut options = Map::new();
    put_texts(
        context,
        &mut options,
        &[("status", "status"), ("bot", "bot"), ("assignee", "assignee"), ("kind", "kind"), ("project", "project"), ("parent", "parent")],
    );
    let list = context.call("tasks.list", [Value::Object(options)])?;
    context.print_with(&list, |list| {
        let tasks = items(Some(list));
        if tasks.is_empty() {
            return "No tasks. Add one with `botkins tasks add`.".to_owned();
        }
        let rows: Vec<Vec<String>> = tasks
            .iter()
            .map(|t| {
                let who = if yes(get(t, "assignee")) {
                    safe(&show(field(get(t, "assignee"), "name")))
                } else if yes(get(t, "bot")) {
                    safe(&show(get(t, "bot")))
                } else if yes(get(t, "orchestrator")) {
                    format!("orch:{}", safe(&show(get(t, "orchestrator"))))
                } else {
                    String::new()
                };
                vec![
                    (if get(t, "kind") == Some(&json!("epic")) { "epic" } else { "task" }).to_owned(),
                    safe(&show(get(t, "title"))),
                    jsv::cell(get(t, "status")),
                    jsv::cell(get(t, "priority")),
                    who,
                    jsv::cell(get(t, "id")),
                ]
            })
            .collect();
        table(&["KIND", "TITLE", "STATUS", "PRIORITY", "BOT", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn task_rows(list: &Value) -> Vec<Vec<String>> {
    items(Some(list))
        .iter()
        .map(|t| vec![safe(&show(get(t, "title"))), jsv::cell(get(t, "status")), jsv::cell(get(t, "priority")), actor_row(t), jsv::cell(get(t, "id"))])
        .collect()
}

fn tasks_inbox(context: &mut Context) -> Result<i32> {
    let mut options = Map::new();
    put_texts(context, &mut options, &[("person", "person"), ("project", "project")]);
    let list = context.call("tasks.inbox", [Value::Object(options)])?;
    context.print_with(&list, |list| {
        if jsv::length(Some(list)) > 0 { table(&["TITLE", "STATUS", "PRIORITY", "ASSIGNEE", "ID"], &task_rows(list)) } else { "Inbox is clear.".to_owned() }
    });
    Ok(Exit::OK)
}

fn tasks_stats(context: &mut Context) -> Result<i32> {
    let mut options = Map::new();
    put_texts(context, &mut options, &[("project", "project"), ("pipeline", "pipeline")]);
    if let Some(hours) = context.opt("stuck-hours") {
        options.insert("stuckHours".to_owned(), json::number(js::parse_number(hours)));
    }
    let stats = context.call("tasks.stats", [Value::Object(options)])?;
    context.print_with(&stats, |s| {
        let throughput = get(s, "throughput");
        let median = if get(s, "leadMedianHours") == Some(&Value::Null) {
            String::new()
        } else {
            format!(", median {} h from first stage to done", show(get(s, "leadMedianHours")))
        };
        let mut lines = vec![format!(
            "{} open, {} done in the last {} days ({} the {} before){median}.",
            show(get(s, "open")),
            show(field(throughput, "done")),
            show(field(throughput, "days")),
            show(field(throughput, "previous")),
            show(field(throughput, "days"))
        )];
        let stages = items(get(s, "stages"));
        if !stages.is_empty() {
            lines.push(String::new());
            let rows: Vec<Vec<String>> = stages
                .iter()
                .map(|st| vec![safe(&show(get(st, "name"))), show(get(st, "medianHours")), show(get(st, "averageHours")), show(get(st, "visits"))])
                .collect();
            lines.push(table(&["STAGE", "MEDIAN H", "AVERAGE H", "VISITS"], &rows));
        }
        lines.push(String::new());
        let stuck = items(get(s, "stuck"));
        if stuck.is_empty() {
            lines.push("Nothing is stuck.".to_owned());
        } else {
            let rows: Vec<Vec<String>> = stuck
                .iter()
                .map(|t| {
                    let stage = if yes(get(t, "stage")) { format!(" ({})", safe(&show(get(t, "stage")))) } else { String::new() };
                    vec![safe(&show(get(t, "title"))), format!("{}{stage}", show(get(t, "reason"))), show(get(t, "hours")), jsv::cell(get(t, "id"))]
                })
                .collect();
            lines.push(table(&["STUCK", "WHY", "HOURS", "ID"], &rows));
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn tasks_filters(context: &mut Context) -> Result<i32> {
    let list = context.call("tasks.filters", [])?;
    context.print_with(&list, |list| {
        let rows: Vec<Vec<String>> = items(Some(list))
            .iter()
            .map(|f| vec![safe(&show(get(f, "name"))), (if yes(get(f, "builtin")) { "built in" } else { "saved" }).to_owned(), jsv::cell(get(f, "id"))])
            .collect();
        table(&["NAME", "KIND", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn tasks_filter(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the filter (its name or id).")?;
    let list = context.call("tasks.filterApply", [json!(reference)])?;
    context.print_with(&list, |list| {
        if jsv::length(Some(list)) > 0 { table(&["TITLE", "STATUS", "PRIORITY", "ASSIGNEE", "ID"], &task_rows(list)) } else { "No tasks match.".to_owned() }
    });
    Ok(Exit::OK)
}

fn tasks_filter_save(context: &mut Context) -> Result<i32> {
    let mut filter = Map::new();
    put_texts(context, &mut filter, &[("project", "project"), ("epic", "epic"), ("assignee", "assignee"), ("reviewer", "reviewer")]);
    put_list(context, &mut filter, "stage", "stages");
    put_list(context, &mut filter, "priority", "priorities");
    if context.flag("stuck") {
        filter.insert("stuck".to_owned(), json!(true));
    }
    if context.flag("blocked") {
        filter.insert("blocked".to_owned(), json!(true));
    }
    let saved = context.call("tasks.filterSave", [json!({ "name": context.args.join(" "), "filter": filter })])?;
    context.print(&saved, format!("Saved the filter {}.", safe(&show(get(&saved, "name")))));
    Ok(Exit::OK)
}

fn tasks_filter_rename(context: &mut Context) -> Result<i32> {
    if context.args.len() < 2 {
        return Err(usage("Name the filter, then its new name."));
    }
    let renamed = context.call("tasks.filterRename", [json!(context.args[0]), json!(context.args[1..].join(" "))])?;
    context.print(&renamed, format!("Renamed it to {}.", safe(&show(get(&renamed, "name")))));
    Ok(Exit::OK)
}

fn tasks_filter_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the filter (its name or id).")?;
    if !confirm(context, &format!("Remove the saved filter {}?", js::quoted(&safe(&reference))))? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("tasks.filterRemove", [json!(reference)])?;
    context.print(&gone, format!("Removed the filter {}.", safe(&show(get(&gone, "name")))));
    Ok(Exit::OK)
}

fn tasks_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the task (its title or id).")?;
    let task = context.call("tasks.get", [json!(reference)])?;
    context.print_with(&task, task_text);
    Ok(Exit::OK)
}

/// The paths of the files a task is given, as full paths.
fn attachments(context: &Context) -> Value {
    json!(context.options.many("attach").iter().map(|file| paths::resolve(Path::new(file), &context.cwd).to_string_lossy().into_owned()).collect::<Vec<_>>())
}

/// "It starts by itself" for a task that was set Ready, or the words for a task that waits.
fn ready_note(t: &Value, ready_line: &str) -> String {
    if get(t, "kind") != Some(&json!("epic")) && get(t, "status") == Some(&json!("ready")) && yes(get(t, "bot")) {
        if jsv::length(get(t, "waitingOn")) > 0 { waits(t) } else { ready_line.to_owned() }
    } else {
        String::new()
    }
}

fn tasks_add(context: &mut Context) -> Result<i32> {
    let title = context.args.join(" ");
    if title.is_empty() {
        return Err(usage("Give the task a title."));
    }
    let details = long_text(context, "details", "details")?;
    let bypass = ship_bypass(context)?;
    let mut data = Map::new();
    data.insert("title".to_owned(), json!(title));
    put_texts(context, &mut data, &[("kind", "kind")]);
    if let Some(details) = details {
        data.insert("details".to_owned(), json!(details));
    }
    if context.options.has("attach") {
        data.insert("attachments".to_owned(), attachments(context));
    }
    put_texts(context, &mut data, &[("bot", "bot"), ("assignee", "assignee"), ("orchestrator", "orchestrator")]);
    put_list(context, &mut data, "reviewer", "reviewers");
    put_texts(
        context,
        &mut data,
        &[
            ("review-rule", "reviewRule"),
            ("target-date", "targetDate"),
            ("review", "review"),
            ("priority", "priority"),
            ("status", "status"),
            ("project", "project"),
            ("parent", "parent"),
        ],
    );
    put_list(context, &mut data, "after", "after");
    put_texts(context, &mut data, &[("pipeline", "pipeline"), ("verifier", "verifier")]);
    if let Some(bypass) = bypass {
        data.insert("shipBypassRules".to_owned(), bypass);
    }
    let data = Value::Object(data);
    let Some(added) = with_script_yes(context, |context, marks| {
        let mut args = vec![data.clone()];
        args.extend(marks);
        context.call_with("tasks.add", args)
    })?
    else {
        return Ok(Exit::FAILED);
    };
    let kind = if get(&added, "kind") == Some(&json!("epic")) { "epic " } else { "task " };
    let who = if yes(get(&added, "bot")) {
        format!(", for {}", safe(&show(get(&added, "bot"))))
    } else if yes(get(&added, "assignee")) {
        format!(", for {}", safe(&show(field(get(&added, "assignee"), "name"))))
    } else {
        String::new()
    };
    let orchestrator = if yes(get(&added, "orchestrator")) { format!(", orchestrator {}", safe(&show(get(&added, "orchestrator")))) } else { String::new() };
    let note = ready_note(&added, &format!(" It starts by itself when {} is free: a turn of the bot's model.", safe(&show(get(&added, "bot")))));
    context.print(&added, format!("Added the {kind}{} ({}{who}{orchestrator}).{note}", safe(&show(get(&added, "title"))), show(get(&added, "status"))));
    Ok(Exit::OK)
}

fn tasks_edit(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the task (its title or id).")?;
    for (name, no) in
        [("bot", "no-bot"), ("assignee", "no-assignee"), ("orchestrator", "no-orchestrator"), ("reviewer", "no-reviewers"), ("target-date", "no-target-date")]
    {
        if context.options.has(name) && context.flag(no) {
            return Err(usage(format!("Give --{name} or --{no}, not both.")));
        }
    }
    for name in ["project", "parent", "after"] {
        if context.options.has(name) && context.flag(&format!("no-{name}")) {
            return Err(usage(format!("Give --{name} or --no-{name}, not both.")));
        }
    }
    if context.options.has("attach") && context.flag("no-attach") {
        return Err(usage("Give --attach or --no-attach, not both."));
    }
    let details = long_text(context, "details", "details")?;
    let bypass = ship_bypass(context)?;
    let mut patch = Map::new();
    put_texts(context, &mut patch, &[("kind", "kind"), ("title", "title")]);
    if let Some(details) = details {
        patch.insert("details".to_owned(), json!(details));
    }
    if context.options.has("attach") {
        patch.insert("attachments".to_owned(), attachments(context));
    }
    if context.flag("no-attach") {
        patch.insert("attachments".to_owned(), json!([]));
    }
    for (option, no, key) in [("bot", "no-bot", "bot"), ("assignee", "no-assignee", "assignee"), ("orchestrator", "no-orchestrator", "orchestrator")] {
        put_texts(context, &mut patch, &[(option, key)]);
        if context.flag(no) {
            patch.insert(key.to_owned(), Value::Null);
        }
    }
    put_list(context, &mut patch, "reviewer", "reviewers");
    if context.flag("no-reviewers") {
        patch.insert("reviewers".to_owned(), json!([]));
    }
    put_texts(context, &mut patch, &[("review-rule", "reviewRule"), ("target-date", "targetDate")]);
    if context.flag("no-target-date") {
        patch.insert("targetDate".to_owned(), Value::Null);
    }
    put_texts(context, &mut patch, &[("review", "review"), ("priority", "priority"), ("project", "project")]);
    if context.flag("no-project") {
        patch.insert("project".to_owned(), Value::Null);
    }
    put_texts(context, &mut patch, &[("parent", "parent")]);
    if context.flag("no-parent") {
        patch.insert("parent".to_owned(), Value::Null);
    }
    put_list(context, &mut patch, "after", "after");
    if context.flag("no-after") {
        patch.insert("after".to_owned(), json!([]));
    }
    if let Some(bypass) = bypass {
        patch.insert("shipBypassRules".to_owned(), bypass);
    }
    if patch.is_empty() {
        return Err(usage(
            "Give what to change: --kind, --title, --details, --attach, --no-attach, --bot, --no-bot, --assignee, --no-assignee, --orchestrator, --no-orchestrator, --reviewer, --no-reviewers, --review-rule, --target-date, --review, --priority, --project, --parent, --after or --ship-bypass.",
        ));
    }
    let patch = Value::Object(patch);
    let Some(changed) = with_script_yes(context, |context, marks| {
        let mut args = vec![json!(reference), patch.clone()];
        args.extend(marks);
        context.call_with("tasks.edit", args)
    })?
    else {
        return Ok(Exit::FAILED);
    };
    let note = ready_note(&changed, &format!(" It is Ready, so it starts by itself when {} is free.", safe(&show(get(&changed, "bot")))));
    context.print(
        &changed,
        format!("Changed the {}{}.{note}", if get(&changed, "kind") == Some(&json!("epic")) { "epic " } else { "task " }, safe(&show(get(&changed, "title")))),
    );
    Ok(Exit::OK)
}

fn tasks_interject(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the task (its title or id), then give the update."));
    }
    let words = words_or_file(context, 1, "update")?;
    if words.is_empty() {
        return Err(usage("Give the update text, or --file <path>."));
    }
    let mut options = Map::new();
    put_texts(context, &mut options, &[("kind", "kind"), ("as", "as")]);
    let r = context.call("tasks.interject", [json!(context.args[0]), json!(words), Value::Object(options)])?;
    let note = if yes(get(&r, "deliveryNote")) {
        format!(" {}", show(get(&r, "deliveryNote")))
    } else {
        match get(&r, "delivery").and_then(Value::as_str) {
            Some("steered") => " Steered live into the active turn.".to_owned(),
            Some("coalescing") => " Queued to steer with recent updates.".to_owned(),
            _ => " Queued for the next turn or stage.".to_owned(),
        }
    };
    let kind = if field(get(&r, "update"), "kind") == Some(&json!("correction")) { "correction" } else { "update" };
    context.print(&r, format!("Added {kind} to {}.{note}", safe(&show(get(&r, "title")))));
    Ok(Exit::OK)
}

fn tasks_review(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the task and decision: approved or changes_requested."));
    }
    let mut options = Map::new();
    put_texts(context, &mut options, &[("note", "note"), ("as", "as")]);
    let updated = context.call("tasks.review", [json!(context.args[0]), json!(context.args[1]), Value::Object(options)])?;
    context.print(&updated, format!("Recorded review on {} (status: {}).", safe(&show(get(&updated, "title"))), show(get(&updated, "status"))));
    Ok(Exit::OK)
}

/// "X is done." or "X is at STAGE (status)." for a task a pipeline moved.
fn staged_text(t: &Value) -> String {
    let title = safe(&show(get(t, "title")));
    if get(t, "status") == Some(&json!("done")) {
        format!("{title} is done.")
    } else {
        let stage = field(get(t, "stage"), "name").filter(|name| !name.is_null()).map_or_else(|| "its stage".to_owned(), |name| show(Some(name)));
        format!("{title} is at {} ({}).", safe(&stage), show(get(t, "status")))
    }
}

fn tasks_stage(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the task and the stage."));
    }
    let mut options = Map::new();
    put_texts(context, &mut options, &[("note", "note")]);
    let updated = context.call("tasks.stage", [json!(context.args[0]), json!(context.args[1]), Value::Object(options)])?;
    context.print(&updated, staged_text(&updated));
    Ok(Exit::OK)
}

fn tasks_gate(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the task and the decision: approve, send_back or ship."));
    }
    let mut options = Map::new();
    put_texts(context, &mut options, &[("note", "note"), ("as", "as")]);
    let updated = context.call("tasks.gate", [json!(context.args[0]), json!(context.args[1]), Value::Object(options)])?;
    context.print(&updated, staged_text(&updated));
    Ok(Exit::OK)
}

fn tasks_pipeline(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the task and the pipeline (or none)."));
    }
    let updated = context.call("tasks.pipeline", [json!(context.args[0]), json!(context.args[1])])?;
    let title = safe(&show(get(&updated, "title")));
    let text = match get(&updated, "pipeline").filter(|pipeline| yes(Some(pipeline))) {
        Some(pipeline) => {
            let name = get(pipeline, "name").filter(|name| !name.is_null()).or(get(pipeline, "id"));
            let at = if yes(get(&updated, "stage")) { format!(", at {}", safe(&show(field(get(&updated, "stage"), "name")))) } else { String::new() };
            format!("{title} moves through {}{at}.", safe(&show(name)))
        }
        None => format!("{title} is on the plain lanes."),
    };
    context.print(&updated, text);
    Ok(Exit::OK)
}

fn tasks_approve(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the task (its title or id).")?;
    let mut options = Map::new();
    put_texts(context, &mut options, &[("note", "note"), ("as", "as")]);
    let updated = context.call("tasks.review", [json!(reference), json!("approved"), Value::Object(options)])?;
    context.print(&updated, format!("Approved {} (status: {}).", safe(&show(get(&updated, "title"))), show(get(&updated, "status"))));
    Ok(Exit::OK)
}

fn tasks_move(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage(format!("Name the task, then the lane: {LANES}.")));
    }
    let note = context.opt("note").map(str::to_owned);
    let (task, lane) = (context.args[0].clone(), context.args[1].clone());
    let Some(moved) = with_script_yes(context, |context, marks| match &note {
        Some(note) => {
            let mut mark = Map::new();
            mark.insert("note".to_owned(), json!(note));
            if let Some(Value::Object(first)) = marks.first() {
                mark.extend(first.clone());
            }
            context.call("tasks.move", [json!(task), json!(lane), Value::Object(mark)])
        }
        None => {
            let mut args = vec![json!(task), json!(lane)];
            args.extend(marks);
            context.call_with("tasks.move", args)
        }
    })?
    else {
        return Ok(Exit::FAILED);
    };
    let ready = get(&moved, "status") == Some(&json!("ready"));
    let tail = if ready && yes(get(&moved, "bot")) && jsv::length(get(&moved, "waitingOn")) > 0 {
        waits(&moved)
    } else if ready && yes(get(&moved, "bot")) {
        format!(" It starts by itself when {} is free: a turn of the bot's model.", safe(&show(get(&moved, "bot"))))
    } else if ready {
        format!(" It has no bot yet. Give it one with `botkins tasks edit {} --bot <bot>`.", shell_word(&show(get(&moved, "title")), "<the task>"))
    } else {
        String::new()
    };
    context.print(&moved, format!("The task {} is now {}.{tail}", safe(&show(get(&moved, "title"))), show(get(&moved, "status"))));
    Ok(Exit::OK)
}

fn tasks_start(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the task (its title or id).")?;
    let before = context.call("tasks.get", [json!(reference)])?;
    let title = show(get(&before, "title"));
    if !yes(get(&before, "bot")) {
        return Err(CliError::new(format!(
            "The task {} has no bot. Give it one with `botkins tasks edit {} --bot <bot>`.",
            safe(&title),
            shell_word(&title, "<the task>")
        )));
    }
    if get(&before, "status") != Some(&json!("working")) {
        context.err(&format!(
            "This starts a turn of the model of {} on the task {}, now. The bot works on it with its tools.",
            safe(&show(get(&before, "bot"))),
            safe(&title)
        ));
    }
    let id = get(&before, "id").cloned().unwrap_or(Value::Null);
    let Some(started) = with_script_yes(context, |context, marks| {
        let mut args = vec![id.clone()];
        args.extend(marks);
        context.call_with("tasks.start", args)
    })?
    else {
        return Ok(Exit::FAILED);
    };
    let name = show(get(&started, "title"));
    let text = if yes(get(&started, "already")) {
        format!("The task {} is working already.", safe(&name))
    } else {
        format!("Started the task {}. Follow it with `botkins tasks show {}`.", safe(&name), shell_word(&name, "<the task>"))
    };
    context.print(&started, text);
    Ok(Exit::OK)
}

fn tasks_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the task (its title or id).")?;
    let found = context.call("tasks.get", [json!(reference)])?;
    context.err(&format!("This deletes the task {} ({}).", safe(&show(get(&found, "title"))), show(get(&found, "status"))));
    if !confirm(context, "Delete the task?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("tasks.remove", [get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Deleted the task {}.", safe(&show(get(&gone, "title")))));
    Ok(Exit::OK)
}

fn notes_list(context: &mut Context) -> Result<i32> {
    let mut options = Map::new();
    put_texts(context, &mut options, &[("task", "task"), ("project", "project"), ("bot", "bot"), ("kind", "kind")]);
    if context.flag("resolved") {
        options.insert("resolved".to_owned(), json!(true));
    }
    let list = context.call("notes.list", [Value::Object(options)])?;
    context.print_with(&list, |list| {
        let notes = items(Some(list));
        if notes.is_empty() {
            "No notes. Bots leave them with note_add while they work on a task or in a project.".to_owned()
        } else {
            notes.iter().map(note_line).collect::<Vec<_>>().join("\n")
        }
    });
    Ok(Exit::OK)
}

/// `Number(text)` when it is a whole number in the range, else None.
fn whole_between(text: &str, low: f64, high: f64) -> Option<f64> {
    let n = js::parse_number(text);
    (n.is_finite() && n.fract() == 0.0 && n >= low && n <= high).then_some(n)
}

fn notes_notebook(context: &mut Context) -> Result<i32> {
    let limit = match context.opt("limit") {
        Some(text) => match whole_between(text, 1.0, 100.0) {
            Some(n) => Some(n),
            None => return Err(usage("Give --limit as a number from 1 to 100.")),
        },
        None => None,
    };
    let mut options = Map::new();
    for key in ["view", "history", "kind", "author", "topic", "task", "since", "until", "cursor"] {
        put_texts(context, &mut options, &[(key, key)]);
    }
    put_texts(context, &mut options, &[("search", "query")]);
    if let Some(limit) = limit {
        options.insert("limit".to_owned(), json::number(limit));
    }
    let reference = one(context, "Name the project (its name or id).")?;
    let page = context.call("notes.notebook", [json!(reference), Value::Object(options)])?;
    let view = context.opt("view").map(str::to_owned);
    context.print_with(&page, |page| notebook_text(page, view.as_deref()));
    Ok(Exit::OK)
}

fn notes_add(context: &mut Context) -> Result<i32> {
    if context.args.is_empty() {
        return Err(usage("Name the project (its name or id), then write the note."));
    }
    let words = js::trim(&context.args[1..].join(" ")).to_owned();
    if words.is_empty() {
        return Err(usage("Write the note after the project."));
    }
    let Some(kind) = context.opt("kind").map(str::to_owned) else {
        return Err(usage("Give its kind: --kind finding, decision, blocker or handoff."));
    };
    let mut input = Map::new();
    input.insert("kind".to_owned(), json!(kind));
    input.insert("text".to_owned(), json!(words));
    for key in ["topic", "branch", "pr", "commit", "artifact", "replaces"] {
        put_texts(context, &mut input, &[(key, key)]);
    }
    if context.flag("suggest-wiki") {
        input.insert("suggestWiki".to_owned(), json!(true));
    }
    let note = context.call("notes.add", [json!(context.args[0]), Value::Object(input)])?;
    context.print(&note, format!("Added the note {} in {}.", show(get(&note, "id")), safe(&show(get(&note, "project")))));
    Ok(Exit::OK)
}

fn notes_resolve(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the note by its id (see `botkins notes list`).")?;
    let mut args = vec![json!(id)];
    if let Some(reason) = context.opt("reason") {
        args.push(json!({ "reason": reason }));
    }
    let note = context.call_with("notes.resolve", args)?;
    context.print(&note, format!("Resolved the note {}.", show(get(&note, "id"))));
    Ok(Exit::OK)
}

fn notes_show(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the note by its id (see `botkins notes list`).")?;
    let note = context.call("notes.get", [json!(id)])?;
    context.print_with(&note, note_line);
    Ok(Exit::OK)
}

fn notes_remove(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name the note by its id (see `botkins notes list`).")?;
    let found = context.call("notes.get", [json!(id)])?;
    context.err(&format!(
        "This deletes the note {} that {} wrote:\n  {}",
        show(get(&found, "id")),
        safe(&show(get(&found, "by"))),
        safe(&show(get(&found, "text")))
    ));
    if !confirm(context, "Delete the note?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("notes.remove", [get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print(&gone, format!("Deleted the note {}.", show(get(&gone, "removed"))));
    Ok(Exit::OK)
}

fn jobs_list(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("jobs.list", [json!(reference)])?;
    context.print_with(&found, |found| {
        let jobs = items(get(found, "jobs"));
        if jobs.is_empty() {
            return format!("No jobs in {}. Start one with `botkins jobs start`.", safe(&show(field(get(found, "project"), "name"))));
        }
        let rows: Vec<Vec<String>> = jobs
            .iter()
            .map(|job| {
                vec![
                    safe(&show(get(job, "title"))),
                    if yes(get(job, "bot")) { safe(&show(get(job, "bot"))) } else { String::new() },
                    jsv::cell(get(job, "where")),
                    job_state(job),
                    if yes(get(job, "branch")) { safe(&show(get(job, "branch"))) } else { String::new() },
                    jsv::cell(get(job, "id")),
                ]
            })
            .collect();
        table(&["JOB", "BOT", "WHERE", "STATE", "BRANCH", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn jobs_setup(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("jobs.setup", [json!(reference), folder_arg(context)])?;
    context.print_with(&found, setup_text);
    Ok(Exit::OK)
}

fn jobs_allow_setup(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the project (its name or id).")?;
    let found = context.call("jobs.setup", [json!(reference), folder_arg(context)])?;
    if !allow_setup(context, &found)? {
        return Ok(Exit::FAILED);
    }
    let setup = jsv::length(get(&found, "setup"));
    context.print(
        &json!({ "project": get(&found, "project").cloned().unwrap_or(Value::Null), "allowed": setup }),
        format!("Allowed {} for {}.", count(setup, "setup command"), safe(&show(field(get(&found, "project"), "name")))),
    );
    Ok(Exit::OK)
}

fn jobs_start(context: &mut Context) -> Result<i32> {
    let Some(reference) = context.args.first().cloned() else {
        return Err(usage("Name the project (its name or id)."));
    };
    let bots: Vec<String> = context.options.many("bot").iter().map(|bot| (*bot).to_owned()).collect();
    if bots.is_empty() {
        return Err(usage("Name a bot with --bot <bot>."));
    }
    let prompt = words_or_file(context, 1, "prompt")?;
    if prompt.is_empty() {
        return Err(usage("Give the prompt as words after the project, or with --file."));
    }
    let mut options = Map::new();
    options.insert("bots".to_owned(), json!(bots));
    options.insert("prompt".to_owned(), json!(prompt));
    if context.flag("checkout") {
        options.insert("checkout".to_owned(), json!(true));
    }
    if context.flag("carry") {
        options.insert("carry".to_owned(), json!(true));
    }
    if let Some(folder) = context.opt("folder").filter(|folder| !folder.is_empty()) {
        options.insert("folder".to_owned(), json!(folder));
    }
    put_texts(context, &mut options, &[("mode", "mode")]);
    if context.flag("no-identity") {
        options.insert("noIdentity".to_owned(), json!(true));
    }
    if !context.flag("checkout") {
        let found = context.call("jobs.setup", [json!(reference), folder_arg(context)])?;
        if !yes(get(&found, "repo")) {
            return Err(CliError::new(format!(
                "The folder of {} is not a git repository, so a job can't have a worktree of its own. Use --checkout.",
                safe(&show(field(get(&found, "project"), "name")))
            )));
        }
        if yes(get(&found, "error")) {
            return Err(CliError::new(safe(&show(get(&found, "error")))));
        }
        if !yes(get(&found, "approved")) && !allow_setup(context, &found)? {
            return Ok(Exit::FAILED);
        }
    }
    let mode = match context.opt("mode") {
        Some(mode) => mode.to_owned(),
        None => show(get(&context.call("projects.get", [json!(reference)])?, "mode")),
    };
    if mode == "yolo" {
        context.err(&format!(
            "This starts {} in the mode yolo.\nEach request of the bot in a job gets a yes with no question, but for one that leaves the sandbox.",
            if bots.len() == 1 { "a job" } else { "jobs" }
        ));
        if !confirm(context, "Start in the mode yolo?")? {
            return Ok(Exit::FAILED);
        }
        options.insert("agreed".to_owned(), json!(true));
    }
    let started = context.call("jobs.start", [json!(reference), Value::Object(options)])?;
    context.print_with(&started, |found| {
        let jobs = items(get(found, "jobs"));
        let mut lines = vec![format!("Started {} in {}:", count(jobs.len(), "job"), safe(&show(field(get(found, "project"), "name"))))];
        for job in jobs {
            let bot = if yes(get(job, "bot")) { safe(&show(get(job, "bot"))) } else { "a bot".to_owned() };
            let place = if yes(get(job, "branch")) { format!(" on {}", safe(&show(get(job, "branch")))) } else { " in your checkout".to_owned() };
            let failed = if get(job, "setup") == Some(&json!("failed")) {
                format!(" (setup failed: see `botkins jobs status {}`)", show(get(job, "id")))
            } else {
                String::new()
            };
            lines.push(format!("  {}  {bot}{place}{failed}", show(get(job, "id"))));
        }
        lines.push("Follow one with `botkins jobs status <job>`.".to_owned());
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn jobs_status(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the job (its chat's id or its title).")?;
    let found = context.call("jobs.status", [json!(reference)])?;
    context.print_with(&found, status_text);
    Ok(Exit::OK)
}

fn jobs_bring_in(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the job (its chat's id or its title).")?;
    let found = context.call("jobs.status", [json!(reference)])?;
    if !yes(get(&found, "canBringIn")) {
        return Err(CliError::new(safe(&show_or(get(&found, "reason").filter(|reason| yes(Some(reason))), "This job can't be brought in."))));
    }
    let files = items(get(&found, "files"));
    let base = safe(&show(get(&found, "base")));
    let mut lines = vec![
        format!("This merges {} into {base} in your checkout, then removes the job's worktree. Git hooks do not run.", safe(&show(get(&found, "branch")))),
        format!("Files ({}), +{} -{}:", files.len(), show(get(&found, "added")), show(get(&found, "removed"))),
    ];
    lines.extend(files.iter().take(40).map(file_line));
    if files.len() > 40 {
        lines.push(format!("  and {} more", files.len() - 40));
    }
    context.err(&lines.join("\n"));
    if !person_confirm(context, "Bring this job in?", "Run `botkins jobs bring-in` at a terminal, or bring the job in from the app.")? {
        return Ok(Exit::FAILED);
    }
    let job_id = field(get(&found, "job"), "id").cloned().unwrap_or(Value::Null);
    let message = context.opt("message").map_or(Value::Null, |message| json!(message));
    let done = context.call("jobs.bringIn", [job_id.clone(), message, json!({ "agreed": true })])?;
    if !yes(get(&done, "ok")) {
        let mut lines = vec![format!("It clashes with {base} in:")];
        lines.extend(items(get(&done, "conflicts")).iter().map(|path| format!("  {}", safe(&show(Some(path))))));
        lines.push(format!("Nothing changed. `botkins jobs catch-up {}` asks the bot to merge {base} into its branch.", show(Some(&job_id))));
        context.err(&lines.join("\n"));
        context.print(&done, "Not brought in.");
        return Ok(Exit::FAILED);
    }
    context.print(&done, format!("Brought in as {}.", show(get(&done, "commit"))));
    Ok(Exit::OK)
}

fn jobs_catch_up(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the job (its chat's id or its title).")?;
    let done = context.call("jobs.catchUp", [json!(reference)])?;
    let job = get(&done, "job");
    let bot = if yes(field(job, "bot")) { safe(&show(field(job, "bot"))) } else { "the bot".to_owned() };
    let branch = safe(&show_or(field(job, "branch").filter(|branch| yes(Some(branch))), "its branch"));
    context.print(&done, format!("Asked {bot} to catch up {branch}."));
    Ok(Exit::OK)
}

fn jobs_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the job (its chat's id or its title).")?;
    let found = context.call("jobs.status", [json!(reference)])?;
    let job_id = field(get(&found, "job"), "id").cloned().unwrap_or(Value::Null);
    let branch = if yes(get(&found, "branch")) { format!(". Its branch {} stays", safe(&show(get(&found, "branch")))) } else { String::new() };
    context.err(&format!("This removes the worktree of the job {}{branch}.", show(Some(&job_id))));
    if !confirm(context, "Remove the worktree?")? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("jobs.remove", [job_id])?;
    context.print(&done, format!("Removed the worktree of {}.", show(field(get(&done, "job"), "id"))));
    Ok(Exit::OK)
}

fn jobs_start_anyway(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the job (its chat's id or its title).")?;
    let done = context.call("jobs.startAnyway", [json!(reference)])?;
    context.print(&done, format!("Sent the prompt of {}.", show(field(get(&done, "job"), "id"))));
    Ok(Exit::OK)
}

fn artifacts_list(context: &mut Context) -> Result<i32> {
    let Some(bot) = context.opt("bot").map(str::to_owned) else {
        return Err(usage("Name the bot with --bot <bot> (see `botkins bots list`)."));
    };
    let mut options = Map::new();
    options.insert("bot".to_owned(), json!(bot));
    put_texts(context, &mut options, &[("chat", "chat"), ("kind", "kind"), ("folder", "folder"), ("cursor", "cursor")]);
    let page = context.call("artifacts.list", [Value::Object(options)])?;
    context.print_with(&page, |found| {
        let list = items(get(found, "items"));
        let mut lines = vec![if list.is_empty() { "No artifacts.".to_owned() } else { artifact_table(list) }];
        if yes(get(found, "nextCursor")) {
            lines.push(format!("More: run this again with --cursor {}", shell_word(&show(get(found, "nextCursor")), "<the cursor>")));
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}

/// A file's type says it is text.
fn is_text(mime: &str) -> bool {
    static TEXT: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    static APPLICATION: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    static SUFFIX: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
    let text = TEXT.get_or_init(|| regex::Regex::new(r"^text/").expect("a fixed pattern"));
    let application = APPLICATION.get_or_init(|| {
        regex::Regex::new(r"^application/(json|xml|javascript|x-javascript|ecmascript|x-yaml|yaml|toml|sql|x-sh|x-ndjson|x-httpd-php)$")
            .expect("a fixed pattern")
    });
    let suffix = SUFFIX.get_or_init(|| regex::Regex::new(r"\+(json|xml)$").expect("a fixed pattern"));
    text.is_match(mime) || application.is_match(mime) || suffix.is_match(mime)
}

/// The text of bytes that come in pieces, as Node's `StringDecoder("utf8")` gives it: a character that a piece cuts in two
/// is held back for the next piece.
#[derive(Default)]
struct Utf8Decoder {
    held: Vec<u8>,
}

impl Utf8Decoder {
    fn write(&mut self, data: &[u8]) -> String {
        self.held.extend_from_slice(data);
        let keep = match std::str::from_utf8(&self.held) {
            Ok(_) => 0,
            Err(error) if error.error_len().is_none() => self.held.len() - error.valid_up_to(),
            Err(_) => 0,
        };
        let end = self.held.len() - keep;
        let text = String::from_utf8_lossy(&self.held[..end]).into_owned();
        self.held.drain(..end);
        text
    }

    fn end(&mut self) -> String {
        let text = if self.held.is_empty() { String::new() } else { "\u{fffd}".to_owned() };
        self.held.clear();
        text
    }
}

fn artifacts_read(context: &mut Context) -> Result<i32> {
    use base64::{Engine, engine::general_purpose::STANDARD};
    use std::io::Write;

    let id = one(context, "Name the artifact (its id or full path).")?;
    let out = context.opt("output").map(|path| paths::resolve(Path::new(path), &context.cwd));
    let mut offset = json!(0);
    let mut artifact: Option<Value> = None;
    let mut decoder = Utf8Decoder::default();
    let mut file: Option<(std::fs::File, std::path::PathBuf)> = None;
    let mut bytes = 0usize;
    let mut chunks = String::new();
    let outcome = (|| -> Result<Option<i32>> {
        loop {
            let part = context.call("artifacts.read", [json!(id), json!({ "offset": offset })])?;
            if artifact.is_none() {
                let found = get(&part, "artifact").cloned().unwrap_or(Value::Null);
                if get(&found, "kind") == Some(&json!("folder")) {
                    return Err(CliError::new(format!(
                        "The artifact {} is a folder. List what is in it with `botkins artifacts list --bot {} --folder {}`.",
                        artifact_name(&found),
                        shell_word(&show(get(&found, "botId")), "<the bot>"),
                        shell_word(&show(get(&found, "id")), "<its id>")
                    )));
                }
                if let Some(out) = &out {
                    if out.exists() && !confirm(context, &format!("The file {} is there already. Replace it?", out.display()))? {
                        return Ok(Some(Exit::FAILED));
                    }
                    let name: String = show_or(get(&found, "name").filter(|name| !name.is_null()), "artifact")
                        .chars()
                        .map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-' { c } else { '_' })
                        .collect();
                    let partial = out.parent().unwrap_or(Path::new("/")).join(format!(".{}.{}.part", js::head(&name, 40), std::process::id()));
                    let handle = {
                        use std::os::unix::fs::OpenOptionsExt;
                        std::fs::OpenOptions::new()
                            .write(true)
                            .create_new(true)
                            .mode(0o644)
                            .open(&partial)
                            .map_err(|error| CliError::new(node_error(&error, "open", Some(&partial.to_string_lossy()))))?
                    };
                    file = Some((handle, partial));
                } else if !is_text(&show(get(&found, "mime"))) {
                    return Err(usage(format!(
                        "The artifact {} is {}, not text, so it is not printed. Save it with --output <path>.",
                        artifact_name(&found),
                        show(get(&found, "mime"))
                    )));
                }
                artifact = Some(found);
            }
            let data = STANDARD.decode(show(get(&part, "data")).as_bytes()).unwrap_or_default();
            bytes += data.len();
            if let Some((handle, _)) = &mut file {
                handle.write_all(&data)?;
            } else if context.json {
                if bytes > MAX_JSON_TEXT {
                    return Err(CliError::new("The artifact is longer than 8 MB, which is too long for --json. Save it with --output <path>."));
                }
                chunks.push_str(&decoder.write(&data));
            } else {
                let piece = decoder.write(&data);
                let shown = if context.stdout.is_tty() { safe_lines(&piece) } else { piece };
                context.stdout.write(&shown);
            }
            match get(&part, "nextOffset") {
                None | Some(Value::Null) => break,
                Some(next) => offset = next.clone(),
            }
        }
        let artifact = artifact.clone().unwrap_or(Value::Null);
        if let (Some((handle, partial)), Some(out)) = (file.take(), &out) {
            drop(handle);
            std::fs::rename(&partial, out).map_err(|error| CliError::new(node_error(&error, "rename", Some(&partial.to_string_lossy()))))?;
            let text = format!("Saved {} ({}) to {}.", artifact_name(&artifact), size(Some(&json!(bytes))), out.display());
            context.print(&json!({ "artifact": artifact, "output": out.to_string_lossy(), "bytes": bytes }), text);
            return Ok(Some(Exit::OK));
        }
        let rest = decoder.end();
        if context.json {
            context.print(&json!({ "artifact": artifact, "text": format!("{chunks}{rest}") }), "");
        } else if !rest.is_empty() {
            let shown = if context.stdout.is_tty() { safe_lines(&rest) } else { rest };
            context.stdout.write(&shown);
        }
        Ok(None)
    })();
    // A file that was not finished is not left behind.
    if let Some((_, partial)) = file.take() {
        let _ = std::fs::remove_file(partial);
    }
    Ok(outcome?.unwrap_or(Exit::OK))
}

fn artifacts_resolve(context: &mut Context) -> Result<i32> {
    let Some(chat) = context.args.first().cloned() else {
        return Err(usage("Give the chat's id, then one or more full paths."));
    };
    let given: Vec<String> = context.args[1..].to_vec();
    if given.is_empty() {
        return Err(usage("Give the chat's id, then one or more full paths."));
    }
    let found = context.call("artifacts.resolve", [json!(chat), json!(given)])?;
    context.print_with(&found, |answer| {
        let rows: Vec<Vec<String>> = items(get(answer, "items"))
            .iter()
            .enumerate()
            .map(|(index, item)| {
                let known = yes(Some(item));
                vec![
                    safe(given.get(index).map_or("undefined", String::as_str)),
                    if known { artifact_name(item) } else { "none".to_owned() },
                    if known { show_or(get(item, "id"), "") } else { String::new() },
                ]
            })
            .collect();
        table(&["PATH", "ARTIFACT", "ID"], &rows)
    });
    Ok(Exit::OK)
}

fn files_places(context: &mut Context) -> Result<i32> {
    let chat = one(context, "Give the chat's id (see `botkins chats list`).")?;
    let found = context.call("files.places", [json!(chat)])?;
    context.print_with(&found, |answer| {
        let rows: Vec<Vec<String>> = items(get(answer, "places"))
            .iter()
            .map(|place| vec![safe(&show(get(place, "name"))), jsv::cell(get(place, "kind")), safe(&show(get(place, "path")))])
            .collect();
        format!("Starts at {}\n{}", safe(&show(get(answer, "start"))), table(&["NAME", "KIND", "PATH"], &rows))
    });
    Ok(Exit::OK)
}

fn files_ls(context: &mut Context) -> Result<i32> {
    let Some(chat) = context.args.first().cloned() else {
        return Err(usage("Give the chat's id, and a folder's full path if you like."));
    };
    if context.args.len() > 2 {
        return Err(usage("Give the chat's id, and a folder's full path if you like."));
    }
    let mut request = Map::new();
    request.insert("chat".to_owned(), json!(chat));
    if let Some(path) = context.args.get(1) {
        request.insert("path".to_owned(), json!(path));
    }
    let found = context.call("files.list", [Value::Object(request)])?;
    context.print_with(&found, |answer| {
        let entries = items(get(answer, "entries"));
        let mut lines = vec![format!("{}{}", safe(&show(get(answer, "path"))), if yes(get(answer, "parent")) { "" } else { " (the top of the disk)" })];
        if entries.is_empty() {
            lines.push("Empty folder.".to_owned());
        } else {
            let rows: Vec<Vec<String>> = entries
                .iter()
                .map(|entry| {
                    let marks: Vec<&str> = [("hidden", "hidden"), ("ignored", "ignored"), ("link", "link")]
                        .iter()
                        .filter(|(key, _)| yes(get(entry, key)))
                        .map(|(_, label)| *label)
                        .collect();
                    vec![
                        format!("{}{}", safe(&show(get(entry, "name"))), if get(entry, "kind") == Some(&json!("folder")) { "/" } else { "" }),
                        if get(entry, "kind") == Some(&json!("file")) { size(get(entry, "size")) } else { String::new() },
                        if yes(get(entry, "mtime")) { ago_now(get(entry, "mtime").unwrap_or(&Value::Null)) } else { String::new() },
                        marks.join(", "),
                    ]
                })
                .collect();
            lines.push(table(&["NAME", "SIZE", "CHANGED", ""], &rows));
        }
        if yes(get(answer, "omitted")) {
            lines.push(format!("{} more not shown.", show(get(answer, "omitted"))));
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn files_find(context: &mut Context) -> Result<i32> {
    let Some(chat) = context.args.first().cloned() else {
        return Err(usage("Give the chat's id, then what to find."));
    };
    let words: Vec<String> = context.args[1..].to_vec();
    if words.is_empty() {
        return Err(usage("Give the chat's id, then what to find."));
    }
    let limit = match context.opt("limit") {
        Some(text) => match whole_between(text, 1.0, 200.0) {
            Some(n) => Some(n),
            None => return Err(usage("Give --limit as a number from 1 to 200.")),
        },
        None => None,
    };
    let mut request = Map::new();
    request.insert("chat".to_owned(), json!(chat));
    put_texts(context, &mut request, &[("in", "path")]);
    request.insert("query".to_owned(), json!(words.join(" ")));
    if let Some(limit) = limit {
        request.insert("limit".to_owned(), json::number(limit));
    }
    let found = context.call("files.find", [Value::Object(request)])?;
    context.print_with(&found, |answer| {
        let list = items(get(answer, "items"));
        let path = safe(&show(get(answer, "path")));
        let mut lines = vec![if list.is_empty() {
            format!("Nothing found under {path}.")
        } else {
            let rows: Vec<Vec<String>> = list
                .iter()
                .map(|item| vec![format!("{}{}", safe(&show(get(item, "path"))), if get(item, "kind") == Some(&json!("folder")) { "/" } else { "" })])
                .collect();
            table(&["PATH"], &rows)
        }];
        if yes(get(answer, "more")) {
            lines.push("More matched: give --limit, or more of the name.".to_owned());
        }
        if yes(get(answer, "partial")) {
            lines.push(format!("The search stopped early: there is a lot under {path}. Look under a folder lower down."));
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}
