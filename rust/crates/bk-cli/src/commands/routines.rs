//! The commands of `desktop/cli/commands/routines.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    datefmt,
    input::{confirm, read_all, secret},
    jsv::{self, field, get, items, show, yes},
    output::{CliError, Exit, Result, ago_now, table, usage},
    shared::{read_text, shell_word},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/routines.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("routines", Node::group("List routines, run one now, and pause or resume one", vec![
                ("show", Node::leaf("Show one routine whole: its bot, its schedule, its next times and its prompt", "botkins routines show <routine>", routines_show)
                    .details("The times are in the routine's time zone, and the zone is printed.")),
                ("runs", Node::leaf("List a routine's latest runs: how each ended and what it said", "botkins routines runs <routine> [--limit <n>] [--run <id>]", routines_runs)
                    .options(vec![Opt::text("limit", "n", "How many runs, 1 to 50 (10)"), Opt::text("run", "id", "Show this one run in full: its length, model, tokens, script output and reply")])
                    .details("Newest first. A run that its script ended with {\"wakeAgent\": false} is `silent`. In a routine's own script, `botkins routines runs \"$BOTKINS_ROUTINE_ID\" --json` reads its earlier runs.")),
                ("when", Node::leaf("Say what a schedule or a cron line means, and when it would run next", "botkins routines when [<cron line>] [--cadence <kind>] [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] [--cron <five fields>] [--timezone <zone>]", routines_when)
                    .options(vec![Opt::text("cadence", "kind", "How often: once, daily, weekdays, weekly or custom"), Opt::text("at", "HH:MM", "The time of day, as 24-hour time such as 09:00"), Opt::text("days", "list", "For weekly: the days, such as mon,wed,fri"), Opt::text("date", "YYYY-MM-DD", "For once: the day"), Opt::text("cron", "five fields", "A cron line: minute, hour, day of the month, month, day of the week. It means --cadence custom"), Opt::text("timezone", "zone", "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins")])
                    .details("The schedule is a kind with its fields: once (--date and --at), daily or weekdays (--at), weekly (--at and --days), or a cron line (--cron). Every time is in the routine's time zone: --timezone, else the zone of the computer that runs Botkins. The command prints the zone. A cron line may be given as the one word of the command: `botkins routines when \"0 9 * * 1-5\"`. It prints the next five times. Nothing is saved.")
                    .arguments(json!([{"name":"cron line","required":false}]))),
                ("add", Node::leaf("Make a routine: a bot does a prompt on a schedule", "botkins routines add <name> --bot <bot> (--prompt <text> | --file <path> | - | --script <text> | --script-file <path>) [--follow-up] [--model <provider/model>] [--effort <level>] (--cadence <kind> [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] | --cron <five fields>) [--timezone <zone>] [--deliver <where>] [--chat <chat>] [--category <name>] [--quiet] [--channel <channel>:<conversation>] [--allow-ready-tasks] [--delete-after-run] [--light-context] [--yes]", routines_add)
                    .options(vec![Opt::text("bot", "bot", "The bot that does the work (its name or id)"), Opt::text("prompt", "text", "What the bot does at each time (up to 4,000 characters)"), Opt::text("file", "path", "Read the prompt from a file. \"-\" reads standard input"), Opt::text("script", "text", "A script that runs on the computer with no model, in place of the prompt (up to 20,000 characters)"), Opt::text("script-file", "path", "Read the script from a file. \"-\" reads standard input"), Opt::flag("follow-up", "With a script: after it, the bot follows the prompt, with the script's output"), Opt::text("model", "provider/model", "The routine's own model (see `botkins models`). \"default\" uses the Default routines model"), Opt::text("effort", "level", "With --model: the thinking level, such as low, medium or high"), Opt::text("cadence", "kind", "How often: once, daily, weekdays, weekly or custom"), Opt::text("at", "HH:MM", "The time of day, as 24-hour time such as 09:00"), Opt::text("days", "list", "For weekly: the days, such as mon,wed,fri"), Opt::text("date", "YYYY-MM-DD", "For once: the day"), Opt::text("cron", "five fields", "A cron line: minute, hour, day of the month, month, day of the week. It means --cadence custom"), Opt::text("timezone", "zone", "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins"), Opt::text("deliver", "where", "Where the result goes: routine (its own chat, the usual way), none, chat, feed, idea or goal"), Opt::text("chat", "chat", "With --deliver chat: which chat (its id or title). Without it: the bot's latest chat"), Opt::text("category", "name", "With --deliver goal: the category (health, relationships, finance, career, interests, productivity or other)"), Opt::flag("quiet", "No notification when a run ends"), Opt::many("channel", "channel:conversation", "Also notify this approved channel conversation (`botkins channels destinations`). Give it again for each one; these replace the list"), Opt::flag("allow-ready-tasks", "Let this routine create Ready tasks assigned to a bot (starts automatically)"), Opt::flag("delete-after-run", "For --cadence once: delete this routine automatically after it finishes"), Opt::flag("light-context", "Run without the bot's profile files and memory"), Opt::flag("yes", "Don't ask first")])
                    .details("The schedule is a kind with its fields: once (--date and --at), daily or weekdays (--at), weekly (--at and --days), or a cron line (--cron). Every time is in the routine's time zone: --timezone, else the zone of the computer that runs Botkins. The command prints the zone. A routine runs its prompt as a bot's turn, or a script on the computer that runs Botkins (--script or --script-file), with no model, in your shell, in the bot's folder, for up to 10 minutes. With --follow-up the bot then follows the prompt with the script's output. A script is shown whole before it is saved. --model gives the routine its own model; without one it uses the Default routines model (`botkins models --routines`). The prompt is a long text: give it with --prompt, with --file, or on standard input with the word -. The command shows the whole routine first (the bot, the schedule in words, the next two times and the prompt), because the bot then runs with nobody watching, and asks. With no terminal it needs --yes. A schedule that runs more often than a bot's own routine tool allows has one more line: how often it runs, and that each run uses the model and can cost money.")
                    .arguments(json!([{"name":"name","required":true}]))),
                ("edit", Node::leaf("Change a routine", "botkins routines edit <routine> [-] [--name <text>] [--prompt <text>] [--file <path>] [--script <text> | --script-file <path> | --no-script] [--follow-up | --no-follow-up] [--model <provider/model|default>] [--effort <level>] [--cadence <kind>] [--at <HH:MM>] [--days <list>] [--date <YYYY-MM-DD>] [--cron <five fields>] [--timezone <zone>] [--deliver <where>] [--chat <chat>] [--category <name>] [--quiet] [--notify] [--channel <channel>:<conversation>] [--no-channels] [--allow-ready-tasks] [--no-ready-tasks] [--delete-after-run | --keep-after-run] [--light-context | --full-context] [--yes]", routines_edit)
                    .options(vec![Opt::text("name", "text", "A new name"), Opt::text("prompt", "text", "What the bot does at each time (up to 4,000 characters)"), Opt::text("file", "path", "Read the prompt from a file. \"-\" reads standard input"), Opt::text("script", "text", "A script that runs on the computer with no model, in place of the prompt (up to 20,000 characters)"), Opt::text("script-file", "path", "Read the script from a file. \"-\" reads standard input"), Opt::flag("follow-up", "With a script: after it, the bot follows the prompt, with the script's output"), Opt::text("model", "provider/model", "The routine's own model (see `botkins models`). \"default\" uses the Default routines model"), Opt::text("effort", "level", "With --model: the thinking level, such as low, medium or high"), Opt::flag("no-script", "Take the script away: the routine runs its prompt as a bot's turn"), Opt::flag("no-follow-up", "With a script: no follow-up action after it"), Opt::text("cadence", "kind", "How often: once, daily, weekdays, weekly or custom"), Opt::text("at", "HH:MM", "The time of day, as 24-hour time such as 09:00"), Opt::text("days", "list", "For weekly: the days, such as mon,wed,fri"), Opt::text("date", "YYYY-MM-DD", "For once: the day"), Opt::text("cron", "five fields", "A cron line: minute, hour, day of the month, month, day of the week. It means --cadence custom"), Opt::text("timezone", "zone", "The time zone of the times, such as Europe/London. Without it: the zone of the computer that runs Botkins"), Opt::text("deliver", "where", "Where the result goes: routine (its own chat, the usual way), none, chat, feed, idea or goal"), Opt::text("chat", "chat", "With --deliver chat: which chat (its id or title). Without it: the bot's latest chat"), Opt::text("category", "name", "With --deliver goal: the category (health, relationships, finance, career, interests, productivity or other)"), Opt::flag("quiet", "No notification when a run ends"), Opt::flag("notify", "Notify when a run ends (the usual way)"), Opt::many("channel", "channel:conversation", "Also notify this approved channel conversation (`botkins channels destinations`). Give it again for each one; these replace the list"), Opt::flag("no-channels", "Stop notifying every channel destination"), Opt::flag("allow-ready-tasks", "Let this routine create Ready tasks assigned to a bot"), Opt::flag("no-ready-tasks", "Keep tasks created by this routine in Later (default)"), Opt::flag("delete-after-run", "For a one-time routine: delete it automatically after it finishes"), Opt::flag("keep-after-run", "Keep a one-time routine listed under Finished after it runs"), Opt::flag("light-context", "Run without the bot's profile files and memory"), Opt::flag("full-context", "Run with the bot's full profile and memory context (default)"), Opt::flag("yes", "Don't ask first")])
                    .details("Only what you name changes. A routine runs its prompt as a bot's turn, or a script on the computer that runs Botkins (--script or --script-file), with no model, in your shell, in the bot's folder, for up to 10 minutes. With --follow-up the bot then follows the prompt with the script's output. A script is shown whole before it is saved. --model gives the routine its own model; without one it uses the Default routines model (`botkins models --routines`). A schedule option changes that part of the schedule: `--at 10:00` moves a daily routine to ten o'clock, and a new --cadence replaces the schedule, so give its fields too. The schedule is a kind with its fields: once (--date and --at), daily or weekdays (--at), weekly (--at and --days), or a cron line (--cron). Every time is in the routine's time zone: --timezone, else the zone of the computer that runs Botkins. The command prints the zone. The prompt can come from --prompt, --file, or standard input with the word -. The command shows the whole routine as it will be, and asks. With no terminal it needs --yes. A routine that is paused stays paused (`botkins routines resume`). A schedule that runs more often than a bot's own routine tool allows has one more line in what it shows: how often it runs, and that each run uses the model and can cost money.")
                    .arguments(json!([{"name":"routine","required":true}]))),
                ("remove", Node::leaf("Remove a routine with its chat and every run it kept", "botkins routines remove <routine> [--yes]", routines_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("This cannot be undone. A routine you only want to stop is paused: `botkins routines pause`.")),
                ("duplicate", Node::leaf("Make a copy of a routine, for the same bot or for another", "botkins routines duplicate <routine> [--bot <bot>] [--name <text>] [--yes]", routines_duplicate)
                    .options(vec![Opt::flag("yes", "Don't ask first"), Opt::text("bot", "bot", "The bot of the copy (its name or id). Without it: the same bot"), Opt::text("name", "text", "A name for the copy. Without it the copy has the same name, and you name it by its id")])
                    .details("The copy has the same prompt, schedule, time zone and result, and its own id. A chat that was chosen for the result is kept only for the same bot. The copy runs on its own schedule, with nobody watching: the command prints it. When the schedule runs more often than a bot's own routine tool allows, the command shows how often and that each run can cost money, and asks first; with no terminal it needs --yes.")
                    .arguments(json!([{"name":"routine","required":true}]))),
                ("schedules", Node::leaf("List the prompts that chats scheduled for themselves (with /every or /after)", "botkins routines schedules [--bot <bot>]", routines_schedules)
                    .options(vec![Opt::text("bot", "bot", "Only this bot's")])
                    .details("These are not routines. Change one with `botkins routines schedule`.")),
                ("schedule", Node::leaf("Pause, resume or delete one schedule of a chat", "botkins routines schedule <chat> <number> <pause|resume|delete> [--yes]", routines_schedule)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("The chat is its id or its title, and the number is the one that `botkins routines schedules` shows. Deleting asks first. A routine's own schedule is changed with `routines pause`, `resume` and `remove`.")
                    .arguments(json!([{"name":"chat","required":true},{"name":"number","required":true},{"name":"action","required":true}]))),
            ])
                .details("A routine is work a bot does on a schedule, with nobody watching. Make one with `routines add`; `routines when` says what a schedule means before you use it.")),
        ("workflows", Node::group("Manage event-based workflows", vec![
                ("list", Node::leaf("List workflows and their status", "botkins workflows list", workflows_list)),
                ("pipelines", Node::leaf("List the task pipelines: the built-in Software pipeline and your own", "botkins workflows pipelines [--project <project id>]", workflows_pipelines)
                    .options(vec![Opt::text("project", "project id", "Only the pipelines this project can bind")])
                    .details("A task pipeline is a workflow of stages. Bind one to a project (`botkins projects pipeline`) or an epic (`botkins tasks pipeline`), and the tasks under it move through its stages, each with an entry action and a gate.")),
                ("pipeline-save", Node::leaf("Create or change a task pipeline from a JSON file", "botkins workflows pipeline-save <file>", workflows_pipeline_save)
                    .details("The file is { id?, name, description?, projectId?, stages: [{ name, mappedStatus, entryAction: { kind, actor?, where?, prompt? }, exitGate: { kind, sendBackTo? } }] }. mappedStatus is later, ready, working, review or done. entryAction.kind is none, run, review or ship. exitGate.kind is auto, person_approval, reviewers_all, reviewers_any, checks_pass or merged. Saving a built-in pipeline's id makes a copy of your own.")),
                ("pipeline-delete", Node::leaf("Delete a task pipeline", "botkins workflows pipeline-delete <id> [--yes]", workflows_pipeline_delete)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("Projects and epics bound to it fall back to none. Its tasks keep their stage history and move on the plain lanes.")),
                ("add", Node::leaf("Create a workflow from a JSON definition file", "botkins workflows add <file>", workflows_add)),
                ("edit", Node::leaf("Update a workflow from a JSON patch file", "botkins workflows edit <id> <file>", workflows_edit)),
                ("remove", Node::leaf("Delete a workflow and its run history", "botkins workflows remove <id> [--yes]", workflows_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])),
                ("pause", Node::leaf("Pause a workflow (stops event and schedule triggers; manual runs still work)", "botkins workflows pause <id>", workflows_pause)),
                ("resume", Node::leaf("Resume a paused workflow", "botkins workflows resume <id>", workflows_resume)),
                ("run", Node::leaf("Run a workflow manually", "botkins workflows run <id>", workflows_run)),
                ("retry", Node::leaf("Retry a failed workflow run from the failed step", "botkins workflows retry <runId> [--allow-uncertain]", workflows_retry)
                    .options(vec![Opt::flag("allow-uncertain", "Override githubUncertain guard on an interrupted GitHub output step (may double-post)")])),
                ("approve", Node::leaf("Approve or reject a workflow step waiting for approval", "botkins workflows approve <runId> <approved|rejected> [--note <text>]", workflows_approve)
                    .options(vec![Opt::text("note", "text", "Optional note passed to downstream steps")])),
                ("cancel", Node::leaf("Cancel a running or waiting workflow run", "botkins workflows cancel <runId>", workflows_cancel)),
                ("export", Node::leaf("Export a workflow as portable JSON (no secrets)", "botkins workflows export <id>", workflows_export)),
                ("import", Node::leaf("Import a workflow from a portable JSON file (starts paused)", "botkins workflows import <file>", workflows_import)),
                ("deliveries", Node::leaf("List recent GitHub webhook/poll deliveries recorded for a workflow", "botkins workflows deliveries <id> [--node <nodeId>] [--limit <n>]", workflows_deliveries)
                    .options(vec![Opt::text("node", "value", "Filter deliveries to one GitHub trigger node id"), Opt::text("limit", "value", "Maximum number of deliveries to return (1-200)")])),
                ("replay", Node::leaf("Replay the last recorded GitHub event on a workflow", "botkins workflows replay <id> [--node <nodeId>]", workflows_replay)
                    .options(vec![Opt::text("node", "value", "Replay from a specific GitHub trigger node id")])),
                ("webhook", Node::leaf("Inspect or configure a workflow's webhook trigger (auth mode and provided secret)", "botkins workflows webhook <id> [--node <nodeId>] [--auth <standard|none|legacy>] [--set-secret]", workflows_webhook)
                    .options(vec![Opt::text("node", "nodeId", "Target a specific webhook trigger node id"), Opt::text("auth", "standard|none|legacy", "Set webhook auth mode (standard, none, or legacy)"), Opt::flag("set-secret", "Read a provided webhook secret from stdin or a hidden prompt (never as a flag)")])
                    .details("Secrets are read from standard input or a hidden prompt and stored in the vault. Without --auth or --set-secret, prints the webhook trigger's path and auth mode.")),
            ])),
    ]
}

fn safe(value: Option<&Value>) -> String {
    jsv::safe(value)
}

fn nothing() -> &'static Value {
    static NULL: Value = Value::Null;
    &NULL
}

fn when(value: Option<&Value>) -> String {
    ago_now(value.unwrap_or(nothing()))
}

fn first<'a>(a: Option<&'a Value>, b: Option<&'a Value>) -> Option<&'a Value> {
    match a {
        None | Some(Value::Null) => b,
        a => a,
    }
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
    read_text(path).map_err(|why| CliError::new(format!("The {what} {path} can't be read: {why}")))
}

/// `JSON.parse(raw)`: a syntax error is an error with V8's words.
fn parse_json(raw: &str) -> Result<Value> {
    if let Some(why) = crate::jsonerr::message(raw) {
        return Err(CliError::new(why));
    }
    serde_json::from_str(raw).map_err(|error| CliError::new(crate::client::json_message(raw, &error)))
}

fn zone_line(zone: Option<&Value>) -> String {
    format!("Time zone: {}", safe(zone))
}

fn at(time: Option<&Value>, zone: Option<&Value>) -> String {
    datefmt::at(time, zone)
}

/// One run in full, as `routines runs --run` prints it.
fn run_text(run: &Value) -> String {
    let seconds = if yes(get(run, "finished")) {
        let parse = |value: Option<&Value>| value.and_then(Value::as_str).and_then(bk_base::time::parse).map_or(f64::NAN, |ms| ms as f64);
        Some(js::round((parse(get(run, "finished")) - parse(get(run, "started"))) / 1000.0))
    } else {
        None
    };
    let block = |title: &str, body: Option<&Value>| -> Vec<String> {
        if !yes(body) {
            return Vec::new();
        }
        let mut lines = vec![String::new(), format!("{title}:")];
        lines.extend(show(body).replace("\r\n", "\n").split('\n').map(|line| format!("    {}", crate::shared::safe(line))));
        lines
    };
    let mut lines = vec![format!(
        "{} · {} · {}{}",
        safe(get(run, "outcome")),
        if get(run, "trigger") == Some(&json!("manual")) { "Run now" } else { "Scheduled" },
        when(get(run, "started")),
        seconds.map_or_else(String::new, |seconds| format!(" · {} s", js::number(seconds)))
    )];
    if yes(get(run, "model")) {
        let tokens = if yes(get(run, "tokens")) { format!(" · {} tokens", js::grouped(jsv::number(get(run, "tokens")))) } else { String::new() };
        lines.push(format!("Model: {}{tokens}", safe(get(run, "model"))));
    }
    if let Some(script) = get(run, "script").filter(|script| yes(Some(script))) {
        lines.push(format!(
            "Script exit code: {}{}",
            jsv::show_or(get(script, "exitCode"), "none"),
            if yes(get(script, "timedOut")) { " (timed out)" } else { "" }
        ));
    }
    if yes(get(run, "delivery")) {
        lines.push(format!("Sent to: {}", safe(get(run, "delivery"))));
    }
    if yes(get(run, "detail")) {
        lines.push(safe(get(run, "detail")));
    }
    lines.extend(block("Script output", get(run, "scriptOutput")));
    lines.extend(block("Reply", get(run, "reply")));
    lines.join("\n")
}

/// A routine as a word for a command: its id when its name cannot be written as one.
fn word(name: Option<&Value>) -> String {
    shell_word(&show(name), "<its id>")
}

const CADENCE_NAMES: [&str; 5] = ["cadence", "at", "days", "date", "cron"];

/// The schedule that the options give; none when none is named. `needed`: it must name a kind.
fn cadence_from(context: &Context, cron_word: Option<&str>, needed: bool) -> Result<Option<Value>> {
    let given = |name: &str| if name == "cron" && cron_word.is_some() { cron_word } else { context.opt(name) };
    if !CADENCE_NAMES.iter().any(|name| given(name).is_some()) {
        if needed {
            return Err(usage(
                "Say when it runs: --cadence once, daily, weekdays or weekly with --at <HH:MM> (weekly also --days, once also --date), or --cron <five fields>.",
            ));
        }
        return Ok(None);
    }
    let (cadence, cron) = (given("cadence"), given("cron"));
    if cron.is_some() && cadence.is_some_and(|cadence| cadence != "custom") {
        return Err(usage("--cron is for --cadence custom."));
    }
    let kind = cadence.or(cron.map(|_| "custom"));
    if needed && kind.is_none_or(str::is_empty) {
        return Err(usage("Say which kind of schedule: --cadence once, daily, weekdays or weekly, or --cron <five fields>."));
    }
    let mut schedule = Map::new();
    if let Some(kind) = kind.filter(|kind| !kind.is_empty()) {
        schedule.insert("kind".to_owned(), json!(kind));
    }
    if let Some(time) = given("at") {
        schedule.insert("time".to_owned(), json!(time));
    }
    if let Some(days) = given("days") {
        let days: Vec<Value> = days.split(|c: char| js::is_space(c) || c == ',').filter(|day| !day.is_empty()).map(|day| json!(day)).collect();
        schedule.insert("days".to_owned(), Value::Array(days));
    }
    if let Some(date) = given("date") {
        schedule.insert("date".to_owned(), json!(date));
    }
    if let Some(cron) = cron {
        schedule.insert("cron".to_owned(), json!(cron));
    }
    Ok(Some(Value::Object(schedule)))
}

/// Where the result goes, from the options.
fn deliver_from(context: &Context) -> Result<Option<Value>> {
    let Some(to) = context.opt("deliver") else {
        if context.opt("chat").is_some() || context.opt("category").is_some() {
            return Err(usage("--chat and --category go with --deliver: --deliver chat --chat <chat>, or --deliver goal --category <name>."));
        }
        return Ok(None);
    };
    let mut deliver = Map::new();
    deliver.insert("to".to_owned(), json!(to));
    if let Some(chat) = context.opt("chat") {
        deliver.insert("chat".to_owned(), json!(chat));
    }
    if let Some(category) = context.opt("category") {
        deliver.insert("category".to_owned(), json!(category));
    }
    Ok(Some(Value::Object(deliver)))
}

/// The prompt, from --prompt, --file or standard input (the word "-"); none when none is given and none is needed.
fn prompt_from(context: &mut Context, needed: bool) -> Result<Option<String>> {
    let (prompt, file) = (context.opt("prompt").map(str::to_owned), context.opt("file").map(str::to_owned));
    let stdin = context.args.iter().any(|arg| arg == "-");
    if [prompt.is_some(), file.is_some(), stdin].into_iter().filter(|given| *given).count() > 1 {
        return Err(usage("Give the prompt one way: --prompt <text>, --file <path>, or - for standard input."));
    }
    if prompt.is_none() && file.is_none() && !stdin {
        if needed {
            return Err(usage("Give the prompt: --prompt <text>, --file <path>, or - to read standard input. The prompt is what the bot does at each time."));
        }
        return Ok(None);
    }
    let prompt = match prompt {
        Some(prompt) => prompt,
        None => text_from(context, if stdin { "-" } else { file.as_deref().unwrap_or("-") }, "prompt file")?,
    };
    if js::trim(&prompt).is_empty() {
        return Err(usage("The prompt is empty."));
    }
    Ok(Some(prompt))
}

/// The script, from --script or --script-file; none when none is given.
fn script_from(context: &mut Context) -> Result<Option<String>> {
    let (script, file) = (context.opt("script").map(str::to_owned), context.opt("script-file").map(str::to_owned));
    if script.is_some() && file.is_some() {
        return Err(usage("Give the script one way: --script <text> or --script-file <path>."));
    }
    if file.as_deref() == Some("-") && (context.args.iter().any(|arg| arg == "-") || context.opt("file") == Some("-")) {
        return Err(usage("Only one of the prompt and the script can come from standard input."));
    }
    let script = match (script, file) {
        (Some(script), _) => Some(script),
        (None, Some(path)) => Some(text_from(context, &path, "script file")?),
        (None, None) => None,
    };
    if script.as_deref().is_some_and(|script| js::trim(script).is_empty()) {
        return Err(usage("The script is empty."));
    }
    Ok(script)
}

/// The notification channels: each as `{ connectionId, conversationId }`.
fn channels_from(context: &Context) -> Result<Option<Value>> {
    let given = context.options.many("channel");
    if given.is_empty() {
        return Ok(None);
    }
    let mut channels = Vec::new();
    for text in given {
        let cut = text.find(':');
        match cut {
            Some(at) if at > 0 && at + 1 < text.len() => channels.push(json!({"connectionId": &text[..at], "conversationId": &text[at + 1..]})),
            _ => return Err(usage("Give --channel as <channel>:<conversation>, as `botkins channels destinations` lists them.")),
        }
    }
    Ok(Some(Value::Array(channels)))
}

/// The model options as the socket takes them.
fn model_from(context: &Context, into: &mut Map) {
    match (context.opt("model"), context.opt("effort")) {
        (Some(model), effort) => {
            into.insert("model".to_owned(), json!(model));
            if let Some(effort) = effort {
                into.insert("effort".to_owned(), json!(effort));
            }
        }
        (None, Some(effort)) => {
            into.insert("effort".to_owned(), json!(effort));
        }
        (None, None) => {}
    }
}

/// The one name of `routines add` and the one routine of the others, without the "-" that means standard input.
fn words(context: &Context, what: &str) -> Result<String> {
    let given: Vec<&String> = context.args.iter().filter(|arg| arg.as_str() != "-").collect();
    if given.len() != 1 {
        return Err(usage(what));
    }
    Ok(given[0].clone())
}

fn result_line(routine: &Value) -> String {
    let deliver = get(routine, "deliver");
    let to = first(field(deliver, "to"), Some(&json!("routine"))).cloned().unwrap_or(Value::Null);
    let chat = if to == json!("chat") {
        if yes(get(routine, "deliverChat")) { format!(" ({})", js::quoted(&safe(get(routine, "deliverChat")))) } else { " (the bot's latest chat)".to_owned() }
    } else {
        String::new()
    };
    let place = match to.as_str() {
        Some("routine") => "in the routine's own chat".to_owned(),
        Some("none") => "nowhere: the bot does the work and gives no reply".to_owned(),
        Some("chat") => "as a message in a chat with the bot".to_owned(),
        Some("feed") => "in the Feed".to_owned(),
        Some("idea") => "in Ideas".to_owned(),
        Some("goal") => "in Goals".to_owned(),
        _ => js::string(&to),
    };
    let category = if yes(field(deliver, "category")) { format!(", category {}", safe(field(deliver, "category"))) } else { String::new() };
    format!("{place}{chat}{category}")
}

fn times_lines(routine: &Value, label: &str) -> Vec<String> {
    let next = items(get(routine, "next"));
    if next.is_empty() {
        return vec![format!("{label}: none (its time has passed)")];
    }
    next.iter()
        .enumerate()
        .map(|(index, time)| {
            format!("{}{}", if index == 0 { format!("{label}: ") } else { " ".repeat(js::len(label) + 2) }, at(Some(time), get(routine, "timezone")))
        })
        .collect()
}

/// A prompt for a screen: each line shown safely, indented.
fn prompt_lines(prompt: Option<&Value>) -> Vec<String> {
    show(prompt).replace("\r\n", "\n").split('\n').map(|line| format!("    {}", crate::shared::safe(&line.replace('\t', "    ")))).collect()
}

/// The routine's own model, as a line; none when it uses the Default routines model.
fn model_line(routine: &Value) -> Vec<String> {
    let Some(model) = get(routine, "model").filter(|model| yes(Some(model))) else { return Vec::new() };
    let text = match model {
        Value::String(text) => text.clone(),
        model => format!(
            "{}{}{}",
            if yes(get(model, "provider")) { format!("{}/", show(get(model, "provider"))) } else { String::new() },
            show(get(model, "model")),
            if yes(get(model, "reasoningEffort")) { format!(" · {}", show(get(model, "reasoningEffort"))) } else { String::new() }
        ),
    };
    vec![format!("Model: {}", crate::shared::safe(&text))]
}

/// What a routine runs, its model and its prompt, as lines: a script whole, because it runs on the computer.
fn run_lines(routine: &Value) -> Vec<String> {
    if let Some(command) = get(routine, "scriptCommand").filter(|command| yes(Some(command))) {
        let mut lines = vec![
            format!("Runs: the script command /{} on this computer, with no model", safe(get(command, "name"))),
            format!("Words it gets: {}", if yes(get(command, "args")) { js::quoted(&safe(get(command, "args"))) } else { "none".to_owned() }),
            "Prompt:".to_owned(),
        ];
        lines.extend(prompt_lines(get(routine, "instructions")));
        lines.push(format!("See its script with `botkins skills show {}`.", shell_word(&show(get(command, "name")), "<the command>")));
        return lines;
    }
    if yes(get(routine, "script")) {
        let follow = yes(get(routine, "followUp"));
        let mut lines = vec![format!("Runs: a script on the computer, with no model{}", if follow { ", then a follow-up action" } else { "" })];
        if let Some(input) = get(routine, "scriptInput").filter(|input| yes(Some(input))) {
            lines.push(format!(
                "Standard input: GET {} using a saved API key ({}). Change in a private chat.",
                safe(get(input, "url")),
                safe(Some(jsv::or(get(input, "header"), &json!("Authorization: Bearer"))))
            ));
        }
        lines.push("Script:".to_owned());
        lines.extend(prompt_lines(get(routine, "script")));
        if follow {
            lines.extend(model_line(routine));
            lines.push("Follow-up prompt:".to_owned());
            lines.extend(prompt_lines(get(routine, "instructions")));
        }
        return lines;
    }
    let mut lines = model_line(routine);
    lines.push("Prompt:".to_owned());
    lines.extend(prompt_lines(get(routine, "instructions")));
    lines
}

fn when_line(routine: &Value) -> String {
    let custom = field(get(routine, "schedule"), "kind") == Some(&json!("custom"));
    format!(
        "{}{}",
        safe(get(routine, "meaning")),
        if get(routine, "meaning") != get(routine, "cadence") && custom { format!("   ({})", safe(get(routine, "cadence"))) } else { String::new() }
    )
}

/// A routine as it is, for `routines show`.
fn routine_text(routine: &Value) -> String {
    let state = if yes(get(routine, "running")) {
        "running"
    } else if yes(get(routine, "finished")) {
        "finished"
    } else if yes(get(routine, "enabled")) {
        "on"
    } else {
        "paused"
    };
    let mut lines = vec![
        format!("{}   {}", safe(get(routine, "name")), show(get(routine, "id"))),
        format!("Bot: {}", safe(Some(jsv::or(get(routine, "bot"), &json!("none"))))),
        format!("When: {}", when_line(routine)),
        zone_line(get(routine, "timezone")),
        format!("State: {state}"),
    ];
    lines.extend(times_lines(routine, if yes(get(routine, "enabled")) { "Next" } else { "Next, when it is on" }));
    if yes(get(routine, "lastRun")) {
        lines.push(format!("Last run: {}", safe(get(routine, "lastRun"))));
    }
    lines.push(format!("Result goes: {}", result_line(routine)));
    lines.push(format!("Notifies: {}", if get(routine, "notify") == Some(&json!(false)) { "no, it runs quietly" } else { "yes" }));
    if yes(get(routine, "deleteAfterRun")) {
        lines.push("After running: deletes itself".to_owned());
    }
    if yes(get(routine, "lightContext")) {
        lines.push("Context: light (skips profile and memory)".to_owned());
    }
    if jsv::filled(get(routine, "notifyChannelsSummary")) {
        lines.push(format!(
            "Channels: {}",
            items(get(routine, "notifyChannelsSummary")).iter().map(|channel| safe(Some(channel))).collect::<Vec<_>>().join(", ")
        ));
    }
    lines.extend(run_lines(routine));
    lines.join("\n")
}

/// The cost of a schedule that runs often: how often, and what each run is.
fn cost_line(routine: &Value) -> Option<String> {
    let minutes = get(routine, "fastMinutes").filter(|minutes| yes(Some(minutes)))?;
    Some(format!(
        "Cost: this runs as often as every {}. Each run uses one model turn, and a model turn can cost money.",
        if minutes == &json!(1) { "minute".to_owned() } else { format!("{} minutes", js::string(minutes)) }
    ))
}

/// The mark that the person agreed to a fast schedule, for the call that follows the yes.
fn agreed_fast(routine: &Value) -> Vec<Value> {
    let mut mark = Map::new();
    if yes(get(routine, "fastMinutes")) {
        mark.insert("fastSchedule".to_owned(), json!(true));
    }
    if yes(get(routine, "scriptCommand")) {
        mark.insert("agreed".to_owned(), json!(true));
    }
    if mark.is_empty() { Vec::new() } else { vec![Value::Object(mark)] }
}

/// The routine as it will be, shown before it is saved.
fn review_text(routine: &Value, adding: bool) -> String {
    let script = yes(get(routine, "script"));
    let mut lines = vec![
        match (script, adding) {
            (true, true) => "This routine runs a script on this computer on a schedule, with nobody watching. Read the script. It will be saved as:",
            (true, false) => {
                "This changes a routine that runs a script on this computer on a schedule, with nobody watching. Read the script. After the change it is:"
            }
            (false, true) => "This routine runs a bot on a schedule, with nobody watching. It will be saved as:",
            (false, false) => "This changes a routine that runs a bot on a schedule, with nobody watching. After the change it is:",
        }
        .to_owned(),
        format!("  Name: {}", safe(get(routine, "name"))),
        format!("  Bot: {}", safe(get(routine, "bot"))),
        format!("  When: {}", when_line(routine)),
        format!("  {}", zone_line(get(routine, "timezone"))),
    ];
    lines.extend(times_lines(routine, "Next").into_iter().map(|line| format!("  {line}")));
    if let Some(cost) = cost_line(routine) {
        lines.push(format!("  {cost}"));
    }
    lines.push(format!("  Result goes: {}", result_line(routine)));
    lines.push(format!("  Notifies: {}", if yes(get(routine, "notify")) { "yes" } else { "no, it runs quietly" }));
    if yes(get(routine, "deleteAfterRun")) {
        lines.push("  After running: deletes itself".to_owned());
    }
    if yes(get(routine, "lightContext")) {
        lines.push("  Context: light (skips profile and memory)".to_owned());
    }
    if jsv::filled(get(routine, "channels")) {
        lines.push(format!("  Channels: {}", items(get(routine, "channels")).iter().map(|channel| safe(Some(channel))).collect::<Vec<_>>().join(", ")));
    }
    if !adding {
        lines.push(format!("  Changes: {}", jsv::join(items(get(routine, "changes")), ", ")));
        if !yes(get(routine, "enabled")) {
            lines.push(format!("  It is paused. Turn it on with `botkins routines resume {}`.", word(get(routine, "name"))));
        }
    }
    lines.extend(run_lines(routine).into_iter().map(|line| format!("  {line}")));
    lines.join("\n")
}

fn clip(value: Option<&Value>, length: usize) -> String {
    let collapsed = {
        let mut out = String::new();
        let mut spaced = false;
        for c in show(value).chars() {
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
    };
    let line = js::trim(&collapsed);
    if js::len(line) > length { format!("{}…", js::head(line, length - 1)) } else { line.to_owned() }
}

fn clip_text(text: &str, length: usize) -> String {
    clip(Some(&json!(text)), length)
}

fn state_of(entry: &Value) -> &'static str {
    if yes(get(entry, "enabled")) { "on" } else { "paused" }
}

fn routines_show(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the routine (its name or id).")?;
    let routine = context.call("routines.get", [json!(reference)])?;
    context.print_with(&routine, routine_text);
    Ok(Exit::OK)
}

fn routines_runs(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the routine (its name or id).")?;
    if let Some(run) = context.opt("run").map(str::to_owned) {
        if context.opt("limit").is_some() {
            return Err(usage("Use --run or --limit, not both."));
        }
        let detail = context.call("routines.runDetail", [json!(reference), json!(run)])?;
        context.print_with(&detail, run_text);
        return Ok(Exit::OK);
    }
    let limit = match context.opt("limit") {
        None => None,
        Some(text) => {
            let n = js::parse_number(text);
            if !(n.is_finite() && n.fract() == 0.0 && (1.0..=50.0).contains(&n)) {
                return Err(usage("--limit is a whole number from 1 to 50."));
            }
            Some(n as i64)
        }
    };
    let mut args = vec![json!(reference)];
    args.extend(limit.map(|limit| json!(limit)));
    let list = context.call_with("routines.runs", args)?;
    let runs = items(Some(&list));
    let text = if runs.is_empty() {
        "This routine has not run yet.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = runs
            .iter()
            .map(|run| {
                vec![
                    when(get(run, "time")),
                    if yes(get(run, "silent")) { "silent".to_owned() } else { jsv::cell(get(run, "status")) },
                    jsv::show_or(get(run, "trigger"), ""),
                    clip_text(&safe(first(get(run, "reply"), first(get(run, "detail"), Some(&json!(""))))), 60),
                ]
            })
            .collect();
        table(&["WHEN", "STATUS", "TRIGGER", "REPLY"], &rows)
    };
    context.print(&list, text);
    Ok(Exit::OK)
}

fn routines_when(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Give the cron line as one word, in quotes."));
    }
    let word_given = context.args.first().cloned();
    if word_given.is_some() && context.opt("cron").is_some() {
        return Err(usage("Give the cron line once: as the word or with --cron."));
    }
    let cadence = cadence_from(context, word_given.as_deref(), true)?;
    let zone = context.opt("timezone").map(str::to_owned);
    let result = context.call("routines.when", [cadence.unwrap_or(Value::Null), zone.as_ref().map_or(Value::Null, |zone| json!(zone))])?;
    let text = [
        safe(get(&result, "meaning")),
        format!("{}{}", zone_line(get(&result, "timezone")), if zone.is_none() { " (the zone of the computer that runs Botkins)" } else { "" }),
        (if yes(get(&result, "repeats")) { "It repeats." } else { "It runs one time." }).to_owned(),
    ]
    .into_iter()
    .chain(times_lines(&result, "Next times"))
    .collect::<Vec<_>>()
    .join("\n");
    context.print(&result, text);
    Ok(Exit::OK)
}

fn routines_add(context: &mut Context) -> Result<i32> {
    let name = words(context, "Give the routine a name, as one word in quotes.")?;
    let Some(bot) = context.opt("bot").map(str::to_owned) else { return Err(usage("Name the bot that does the work: --bot <bot>.")) };
    let script = script_from(context)?;
    let follow_up = context.flag("follow-up");
    if follow_up && script.is_none() {
        return Err(usage("--follow-up goes with a script: --script <text> or --script-file <path>."));
    }
    // A script alone needs no prompt; its follow-up action does.
    let prompt = prompt_from(context, script.is_none() || follow_up)?;
    let mut data = Map::new();
    data.insert("bot".to_owned(), json!(bot));
    data.insert("name".to_owned(), json!(name));
    if let Some(prompt) = &prompt {
        data.insert("prompt".to_owned(), json!(prompt));
    }
    if let Some(script) = &script {
        data.insert("script".to_owned(), json!(script));
        data.insert("followUp".to_owned(), json!(follow_up));
    }
    model_from(context, &mut data);
    data.insert("cadence".to_owned(), cadence_from(context, None, true)?.unwrap_or(Value::Null));
    if let Some(zone) = context.opt("timezone") {
        data.insert("timezone".to_owned(), json!(zone));
    }
    if let Some(deliver) = deliver_from(context)? {
        data.insert("deliver".to_owned(), deliver);
    }
    if context.flag("quiet") {
        data.insert("notify".to_owned(), json!(false));
    }
    if let Some(channels) = channels_from(context)? {
        data.insert("notifyChannels".to_owned(), channels);
    }
    for (option, key) in [("allow-ready-tasks", "allowReadyTasks"), ("delete-after-run", "deleteAfterRun"), ("light-context", "lightContext")] {
        if context.flag(option) {
            data.insert(key.to_owned(), json!(true));
        }
    }
    let data = Value::Object(data);
    let review = context.call("routines.review", [Value::Null, data.clone()])?;
    context.err(&review_text(&review, true));
    if !confirm(context, "Save this routine?")? {
        context.note("Nothing was saved.");
        return Ok(Exit::FAILED);
    }
    let mut args = vec![data];
    args.extend(agreed_fast(&review));
    let routine = context.call_with("routines.add", args)?;
    let first_time = items(get(&routine, "next")).first();
    let text = format!(
        "Added {} ({}). It is on{}.",
        safe(get(&routine, "name")),
        show(get(&routine, "id")),
        match first_time {
            Some(time) if yes(Some(time)) => format!(", and runs next at {}", at(Some(time), get(&routine, "timezone"))),
            _ => String::new(),
        }
    );
    context.print(&routine, text);
    Ok(Exit::OK)
}

fn routines_edit(context: &mut Context) -> Result<i32> {
    let reference = words(context, "Name the routine (its name or id).")?;
    let both = |context: &Context, one: &str, other: &str, what: &str| -> Result<()> {
        if context.flag(one) && context.flag(other) { Err(usage(format!("Give {what}, not both."))) } else { Ok(()) }
    };
    both(context, "quiet", "notify", "--quiet or --notify")?;
    if !context.options.many("channel").is_empty() && context.flag("no-channels") {
        return Err(usage("Give --channel or --no-channels, not both."));
    }
    both(context, "follow-up", "no-follow-up", "--follow-up or --no-follow-up")?;
    both(context, "allow-ready-tasks", "no-ready-tasks", "--allow-ready-tasks or --no-ready-tasks")?;
    both(context, "delete-after-run", "keep-after-run", "--delete-after-run or --keep-after-run")?;
    both(context, "light-context", "full-context", "--light-context or --full-context")?;
    let script = script_from(context)?;
    if script.is_some() && context.flag("no-script") {
        return Err(usage("Give a script or --no-script, not both."));
    }
    let prompt = prompt_from(context, false)?;
    let mut patch = Map::new();
    if let Some(name) = context.opt("name") {
        patch.insert("name".to_owned(), json!(name));
    }
    if let Some(prompt) = &prompt {
        patch.insert("prompt".to_owned(), json!(prompt));
    }
    if let Some(script) = &script {
        patch.insert("script".to_owned(), json!(script));
    }
    if context.flag("no-script") {
        patch.insert("script".to_owned(), Value::Null);
    }
    if context.flag("follow-up") || context.flag("no-follow-up") {
        patch.insert("followUp".to_owned(), json!(context.flag("follow-up")));
    }
    model_from(context, &mut patch);
    if let Some(cadence) = cadence_from(context, None, false)? {
        patch.insert("cadence".to_owned(), cadence);
    }
    if let Some(zone) = context.opt("timezone") {
        patch.insert("timezone".to_owned(), json!(zone));
    }
    if let Some(deliver) = deliver_from(context)? {
        patch.insert("deliver".to_owned(), deliver);
    }
    if context.flag("quiet") || context.flag("notify") {
        patch.insert("notify".to_owned(), json!(context.flag("notify")));
    }
    if let Some(channels) = channels_from(context)? {
        patch.insert("notifyChannels".to_owned(), channels);
    }
    if context.flag("no-channels") {
        patch.insert("notifyChannels".to_owned(), Value::Null);
    }
    if context.flag("allow-ready-tasks") || context.flag("no-ready-tasks") {
        patch.insert("allowReadyTasks".to_owned(), json!(context.flag("allow-ready-tasks")));
    }
    if context.flag("delete-after-run") || context.flag("keep-after-run") {
        patch.insert("deleteAfterRun".to_owned(), json!(context.flag("delete-after-run")));
    }
    if context.flag("light-context") || context.flag("full-context") {
        patch.insert("lightContext".to_owned(), json!(context.flag("light-context")));
    }
    if patch.is_empty() {
        return Err(usage("Say what to change. `botkins help routines edit` lists the options."));
    }
    let patch = Value::Object(patch);
    let review = context.call("routines.review", [json!(reference), patch.clone()])?;
    if !jsv::filled(get(&review, "changes")) {
        let mut unsaved = review.as_object().cloned().unwrap_or_default();
        unsaved.insert("saved".to_owned(), json!(false));
        context.print(&Value::Object(unsaved), "Nothing changes: the routine is already so.");
        return Ok(Exit::OK);
    }
    context.err(&review_text(&review, false));
    if !confirm(context, "Save this change?")? {
        context.note("Nothing was saved.");
        return Ok(Exit::FAILED);
    }
    let mut args = vec![get(&review, "id").cloned().unwrap_or(Value::Null), patch];
    args.extend(agreed_fast(&review));
    let routine = context.call_with("routines.edit", args)?;
    let text = format!("Saved {}.", safe(get(&routine, "name")));
    context.print(&routine, text);
    Ok(Exit::OK)
}

fn routines_remove(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the routine (its name or id).")?;
    let routine = context.call("routines.get", [json!(reference)])?;
    context.err(&format!(
        "This removes the routine {} of {} with its own chat and every run it kept.",
        js::quoted(&safe(get(&routine, "name"))),
        safe(Some(jsv::or(get(&routine, "bot"), &json!("no bot"))))
    ));
    if !confirm(context, "Remove it?")? {
        return Ok(Exit::FAILED);
    }
    let gone = context.call("routines.remove", [get(&routine, "id").cloned().unwrap_or(Value::Null)])?;
    let text = format!("Removed {}.", safe(get(&gone, "name")));
    context.print(&gone, text);
    Ok(Exit::OK)
}

fn routines_duplicate(context: &mut Context) -> Result<i32> {
    let reference = one(context, "Name the routine (its name or id).")?;
    let source = context.call("routines.get", [json!(reference)])?;
    if yes(get(&source, "fastMinutes")) {
        let cost = cost_line(&source).unwrap_or_default();
        context.err(&format!(
            "This copies the routine {}, which runs a bot on a schedule with nobody watching. The copy has the same schedule:\n  When: {}\n  {}\n  {cost}",
            js::quoted(&safe(get(&source, "name"))),
            when_line(&source),
            zone_line(get(&source, "timezone"))
        ));
        if !confirm(context, "Make the copy?")? {
            context.note("Nothing was copied.");
            return Ok(Exit::FAILED);
        }
    }
    let mut args = vec![
        get(&source, "id").cloned().unwrap_or(Value::Null),
        context.opt("bot").map_or(Value::Null, |bot| json!(bot)),
        context.opt("name").map_or(Value::Null, |name| json!(name)),
    ];
    args.extend(agreed_fast(&source));
    let copy = context.call_with("routines.duplicate", args)?;
    let runs_next = match items(get(&copy, "next")).first() {
        Some(time) if yes(Some(time)) => format!(". It runs next at {}", at(Some(time), get(&copy, "timezone"))),
        _ => String::new(),
    };
    let text = format!("Copied to {} ({}) for {}{runs_next}.", safe(get(&copy, "name")), show(get(&copy, "id")), safe(get(&copy, "bot")));
    context.print(&copy, text);
    Ok(Exit::OK)
}

fn routines_schedules(context: &mut Context) -> Result<i32> {
    let list = context.call("routines.schedules", [context.opt("bot").map_or(Value::Null, |bot| json!(bot))])?;
    let entries = items(Some(&list));
    let text = if entries.is_empty() {
        "No chat has a schedule.".to_owned()
    } else {
        let rows: Vec<Vec<String>> = entries
            .iter()
            .map(|entry| {
                vec![
                    crate::shared::safe(&clip(get(entry, "chat"), 30)),
                    jsv::cell(get(entry, "id")),
                    safe(Some(jsv::or(get(entry, "bot"), &json!("")))),
                    safe(get(entry, "when")),
                    state_of(entry).to_owned(),
                    if yes(get(entry, "nextRun")) { at(get(entry, "nextRun"), first(get(entry, "timezone"), None)) } else { String::new() },
                    crate::shared::safe(&clip(get(entry, "prompt"), 40)),
                    jsv::cell(get(entry, "chatId")),
                ]
            })
            .collect();
        table(&["CHAT", "NUMBER", "BOT", "WHEN", "STATE", "NEXT", "PROMPT", "CHAT ID"], &rows)
    };
    context.print(&list, text);
    Ok(Exit::OK)
}

fn routines_schedule(context: &mut Context) -> Result<i32> {
    if context.args.len() != 3 {
        return Err(usage("Give the chat, the number of its schedule, and pause, resume or delete."));
    }
    let (chat, number, action) = (context.args[0].clone(), context.args[1].clone(), context.args[2].clone());
    if !["pause", "resume", "delete"].contains(&action.as_str()) {
        return Err(usage("Say pause, resume or delete."));
    }
    if action == "delete" {
        let list = context.call("routines.schedules", [])?;
        let entry = items(Some(&list)).iter().find(|item| {
            (get(item, "chatId").and_then(Value::as_str) == Some(chat.as_str()) || show(get(item, "chat")).to_lowercase() == chat.to_lowercase())
                && show(get(item, "id")) == number
        });
        if let Some(entry) = entry {
            context.err(&format!(
                "This deletes the schedule {} of the chat {}: {}, {}.",
                show(get(entry, "id")),
                js::quoted(&safe(get(entry, "chat"))),
                safe(get(entry, "when")),
                js::quoted(&crate::shared::safe(&clip(get(entry, "prompt"), 80)))
            ));
        }
        if !confirm(context, "Delete it?")? {
            return Ok(Exit::FAILED);
        }
    }
    let done = context.call("routines.schedule", [json!(chat), json!(number), json!(action)])?;
    let verb = if yes(get(&done, "removed")) {
        "Deleted"
    } else if yes(get(&done, "enabled")) {
        "Resumed"
    } else {
        "Paused"
    };
    let text = format!("{verb} schedule {} of {}.", show(get(&done, "id")), safe(get(&done, "chat")));
    context.print(&done, text);
    Ok(Exit::OK)
}

// ── Workflows ───────────────────────────────────────────────────────────────────────────────────

/// The workflows of an answer: the host gives them beside their runs. An older one gave the bare list.
fn workflows_of(answer: &Value) -> &[Value] {
    if answer.is_array() { items(Some(answer)) } else { items(get(answer, "workflows")) }
}

fn workflows_text(answer: &Value) -> String {
    let flows = workflows_of(answer);
    if flows.is_empty() {
        return "No workflows yet.".to_owned();
    }
    let rows: Vec<Vec<String>> = flows
        .iter()
        .map(|w| {
            vec![
                safe(get(w, "name")),
                (if yes(get(w, "enabled")) { "Active" } else { "Paused" }).to_owned(),
                jsv::length(get(w, "nodes")).to_string(),
                jsv::cell(get(w, "id")),
            ]
        })
        .collect();
    table(&["NAME", "STATE", "STEPS", "ID"], &rows)
}

fn workflows_list(context: &mut Context) -> Result<i32> {
    let answer = context.call("workflows.list", [])?;
    let text = workflows_text(&answer);
    context.print(&answer, text);
    Ok(Exit::OK)
}

/// `value.stages.map(...)` of JS: a missing list is a TypeError that nobody catches, so it ends the command with V8's words.
fn stage_names(value: &Value) -> Result<String> {
    let stages = match get(value, "stages") {
        Some(Value::Array(stages)) => stages,
        None => return Err(CliError::new("Cannot read properties of undefined (reading 'map')")),
        Some(Value::Null) => return Err(CliError::new("Cannot read properties of null (reading 'map')")),
        Some(_) => return Err(CliError::new("p.stages.map is not a function")),
    };
    Ok(stages.iter().map(|stage| safe(get(stage, "name"))).collect::<Vec<_>>().join(" → "))
}

fn workflows_pipelines(context: &mut Context) -> Result<i32> {
    let list = context.call("workflows.pipelines", [context.opt("project").map_or(Value::Null, |project| json!(project))])?;
    let mut rows: Vec<Vec<String>> = Vec::new();
    for p in items(Some(&list)) {
        rows.push(vec![
            format!("{}{}", safe(get(p, "name")), if yes(get(p, "builtin")) { " (built in)" } else { "" }),
            stage_names(p)?,
            jsv::cell(get(p, "id")),
        ]);
    }
    let text = table(&["NAME", "STAGES", "ID"], &rows);
    context.print(&list, text);
    Ok(Exit::OK)
}

fn workflows_pipeline_save(context: &mut Context) -> Result<i32> {
    let file = one(context, "Give a JSON file (or - for stdin).")?;
    let raw = text_from(context, &file, "pipeline file")?;
    let saved = context.call("workflows.pipelineSave", [parse_json(&raw)?])?;
    let stages = stage_names(&saved)?;
    let text = format!("Saved the pipeline {} ({}): {stages}.", safe(get(&saved, "name")), show(get(&saved, "id")));
    context.print(&saved, text);
    Ok(Exit::OK)
}

fn workflows_pipeline_delete(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the pipeline's id.")?;
    if !confirm(context, &format!("Delete pipeline {id}?"))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("workflows.pipelineDelete", [json!(id)])?;
    context.print(&done, "Deleted the pipeline.");
    Ok(Exit::OK)
}

fn workflows_add(context: &mut Context) -> Result<i32> {
    let file = one(context, "Give a JSON file (or - for stdin).")?;
    let raw = text_from(context, &file, "workflow file")?;
    let created = context.call("workflows.add", [parse_json(&raw)?])?;
    let text = format!("Created workflow {} ({}).", safe(get(&created, "name")), show(get(&created, "id")));
    context.print(&created, text);
    Ok(Exit::OK)
}

fn workflows_edit(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the workflow id and a JSON patch file."));
    }
    let (id, file) = (context.args[0].clone(), context.args[1].clone());
    let raw = text_from(context, &file, "workflow patch file")?;
    let updated = context.call("workflows.edit", [json!(id), parse_json(&raw)?])?;
    let text = format!("Updated workflow {}.", safe(get(&updated, "name")));
    context.print(&updated, text);
    Ok(Exit::OK)
}

fn workflows_remove(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    if !confirm(context, &format!("Remove workflow {id}?"))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("workflows.remove", [json!(id)])?;
    let text = format!("Removed workflow {}.", safe(get(&done, "name")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn workflows_pause(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let done = context.call("workflows.pause", [json!(id)])?;
    let text = format!("Paused {}.", safe(get(&done, "name")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn workflows_resume(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let done = context.call("workflows.resume", [json!(id)])?;
    let text = format!("Resumed {}.", safe(get(&done, "name")));
    context.print(&done, text);
    Ok(Exit::OK)
}

fn workflows_run(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let run = context.call("workflows.run", [json!(id), json!({})])?;
    let text = format!("Started run {} ({}).", show(get(&run, "id")), show(get(&run, "status")));
    context.print(&run, text);
    Ok(Exit::OK)
}

fn workflows_retry(context: &mut Context) -> Result<i32> {
    let run_id = one(context, "Give the run id.")?;
    let allow = context.flag("allow-uncertain");
    let result = if allow {
        context.call("workflows.retry", [json!(run_id), Value::Null, json!({"allowUncertainRetry": true})])?
    } else {
        context.call("workflows.retry", [json!(run_id)])?
    };
    let text = if allow {
        format!("Retrying run {} (allowing uncertain GitHub retry).", show(get(&result, "id")))
    } else {
        format!("Retrying run {}.", show(get(&result, "id")))
    };
    context.print(&result, text);
    Ok(Exit::OK)
}

fn workflows_approve(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Give the run id and approved or rejected."));
    }
    let (run_id, decision) = (context.args[0].clone(), context.args[1].clone());
    let note = context.opt("note").unwrap_or_default().to_owned();
    let run = context.call("workflows.approve", [json!(run_id), Value::Null, json!(decision), json!(note)])?;
    let text = format!("Recorded {decision} on run {}.", show(get(&run, "id")));
    context.print(&run, text);
    Ok(Exit::OK)
}

fn workflows_cancel(context: &mut Context) -> Result<i32> {
    let run_id = one(context, "Give the run id.")?;
    let run = context.call("workflows.cancel", [json!(run_id)])?;
    let text = format!("Cancelled run {}.", show(get(&run, "id")));
    context.print(&run, text);
    Ok(Exit::OK)
}

fn workflows_export(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let exported = context.call("workflows.export", [json!(id)])?;
    let text = js::string(&exported);
    context.print(&exported, text);
    Ok(Exit::OK)
}

fn workflows_import(context: &mut Context) -> Result<i32> {
    let file = one(context, "Give a workflow JSON file (or - for stdin).")?;
    let raw = text_from(context, &file, "workflow file")?;
    let imported = context.call("workflows.import", [json!(raw), json!({})])?;
    let text = format!("Imported workflow {} (paused).", safe(field(get(&imported, "workflow"), "name")));
    context.print(&imported, text);
    Ok(Exit::OK)
}

fn workflows_deliveries(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let node = context.opt("node").filter(|node| !node.is_empty()).map_or(Value::Null, |node| json!(node));
    let limit = match context.opt("limit").filter(|limit| !limit.is_empty()) {
        Some(limit) => js::parse_number(limit),
        None => 50.0,
    };
    let rows = context.call("workflows.deliveries", [json!(id), node, json::number(limit)])?;
    let list = items(Some(&rows));
    let text = if list.is_empty() {
        "No GitHub deliveries recorded yet.".to_owned()
    } else {
        list.iter()
            .map(|d| {
                let reason = if yes(get(d, "reason")) { format!("/{}", show(get(d, "reason"))) } else { String::new() };
                let repository = if yes(get(d, "repository")) { show(get(d, "repository")) } else { "-".to_owned() };
                let number = if yes(get(d, "number")) { format!("#{}", show(get(d, "number"))) } else { String::new() };
                format!("{}{reason}\t{}\t{repository}{number}\t{}", show(get(d, "outcome")), show(get(d, "event")), show(get(d, "deliveryId")))
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    context.print(&rows, text);
    Ok(Exit::OK)
}

fn workflows_replay(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let node = context.opt("node").filter(|node| !node.is_empty()).map_or(Value::Null, |node| json!(node));
    let run = context.call("workflows.replay", [json!(id), node])?;
    let ran = get(&run, "context");
    let event = if yes(field(ran, "event")) { show(field(ran, "event")) } else { "github".to_owned() };
    let repository = if yes(field(ran, "repository")) { show(field(ran, "repository")) } else { "-".to_owned() };
    let number = if yes(field(ran, "number")) { format!("#{}", show(field(ran, "number"))) } else { String::new() };
    let text = format!("Replayed {event} ({repository}{number}) -> run {} ({}).", show(get(&run, "id")), show(get(&run, "status")));
    context.print(&run, text);
    Ok(Exit::OK)
}

fn webhook_text(w: &Value, head: String, none_note: &str) -> String {
    let mode = get(w, "authMode");
    let secret_line = if mode == Some(&json!("none")) {
        none_note.to_owned()
    } else if yes(get(w, "hasSecret")) {
        "configured in vault".to_owned()
    } else {
        "not set".to_owned()
    };
    [head, format!("Path: {}", jsv::show_or(get(w, "path"), "(pending)")), format!("Auth: {}", show(mode)), format!("Secret: {secret_line}")].join("\n")
}

fn workflows_webhook(context: &mut Context) -> Result<i32> {
    let id = one(context, "Give the workflow id.")?;
    let node_id = context.opt("node").filter(|node| !node.is_empty()).map(str::to_owned);
    let auth = context.opt("auth").map(str::to_owned);
    if auth.as_deref().is_some_and(|auth| !["standard", "none", "legacy"].contains(&auth)) {
        return Err(usage("--auth must be standard, none, or legacy."));
    }
    let wants_secret = context.flag("set-secret");
    if auth.is_none() && !wants_secret {
        let listed = context.call("workflows.list", [])?;
        let Some(wf) = workflows_of(&listed).iter().find(|w| get(w, "id").and_then(Value::as_str) == Some(id.as_str())) else {
            return Err(CliError::new("Workflow not found."));
        };
        let triggers: Vec<&Value> =
            items(get(wf, "nodes")).iter().filter(|n| get(n, "kind") == Some(&json!("trigger")) && get(n, "triggerKind") == Some(&json!("webhook"))).collect();
        if triggers.is_empty() {
            return Err(CliError::new("This workflow has no webhook trigger."));
        }
        let node = match &node_id {
            Some(wanted) => triggers.iter().find(|n| get(n, "id").and_then(Value::as_str) == Some(wanted.as_str())).copied(),
            None if triggers.len() == 1 => Some(triggers[0]),
            None => None,
        };
        let Some(node) = node else {
            return Err(CliError::new(match &node_id {
                Some(wanted) => format!("Webhook trigger \"{wanted}\" not found."),
                None => "This workflow has more than one webhook trigger. Pass --node <nodeId>.".to_owned(),
            }));
        };
        let config = get(node, "config");
        let route = field(config, "routeId").filter(|route| yes(Some(route)));
        let mut info = Map::new();
        info.insert("workflowId".to_owned(), get(wf, "id").cloned().unwrap_or(Value::Null));
        if let Some(name) = get(wf, "name") {
            info.insert("name".to_owned(), name.clone());
        }
        info.insert("nodeId".to_owned(), get(node, "id").cloned().unwrap_or(Value::Null));
        info.insert("routeId".to_owned(), first(field(config, "routeId"), None).cloned().unwrap_or(Value::Null));
        info.insert("path".to_owned(), route.map_or(Value::Null, |route| json!(format!("/botkins/v1/webhooks/{}", show(Some(route))))));
        info.insert("authMode".to_owned(), first(field(config, "authMode"), None).cloned().unwrap_or_else(|| json!("legacy")));
        info.insert("hasSecret".to_owned(), json!(yes(field(config, "hasSecret"))));
        let info = Value::Object(info);
        let head = format!("{} ({})", safe(get(&info, "name")), show(get(&info, "nodeId")));
        let text = webhook_text(&info, head, "not used (no authentication)");
        context.print(&info, text);
        return Ok(Exit::OK);
    }
    let provided = if wants_secret { Some(secret(context, "Webhook secret (not shown): ")?) } else { None };
    let mut request = Map::new();
    if let Some(node) = &node_id {
        request.insert("nodeId".to_owned(), json!(node));
    }
    if let Some(auth) = &auth {
        request.insert("authMode".to_owned(), json!(auth));
    }
    if let Some(provided) = &provided {
        request.insert("secret".to_owned(), json!(provided));
    }
    let done = context.call("workflows.webhook", [json!(id), Value::Object(request)])?;
    let head = format!("Updated webhook trigger on {} ({}).", safe(get(&done, "name")), show(get(&done, "nodeId")));
    let text = webhook_text(&done, head, "not used (anyone with the URL can start this workflow)");
    context.print(&done, text);
    Ok(Exit::OK)
}
