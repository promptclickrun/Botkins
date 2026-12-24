//! The commands of `desktop/cli/commands/node.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::workspace::approval_action,
    context::Context,
    input::{ask, confirm},
    jsv::{field, filled, get, items, length, plain, show, show_or, string, yes},
    output::{Exit, Result, ago_now, table, usage},
};
use bk_base::{Map, Value, js, json, json::number};

/// The commands of `cli/commands/node.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("node", Node::group("Run this computer as a Botkins node host and control its policy, approvals, folders and grants", vec![
                ("status", Node::leaf("Show node host status, policy, pending approvals, shared folders, grants and recent audit log", "botkins node status", status)),
                ("approvals", Node::leaf("List pending node host approval requests", "botkins node approvals", approvals)),
                ("approve", Node::leaf("Approve or deny a pending node host request at an interactive terminal", "botkins node approve <request-id>", approve)),
                ("audit", Node::leaf("Show the node host audit log", "botkins node audit [--limit <count>]", audit)
                    .options(vec![Opt::text("limit", "count", "Maximum number of entries to show (default 50)")])),
                ("policy", Node::leaf("Set the node host shell execution policy mode (deny, allowlist, ask, full)", "botkins node policy <mode>", policy)),
                ("allowlist", Node::leaf("Inspect or change this node's shell allowlist rules", "botkins node allowlist [--add <pattern>] [--bot <bot-id>] [--remove <rule-id>]", allowlist)
                    .options(vec![Opt::text("add", "pattern", "Add an executable name or path glob pattern"), Opt::text("bot", "bot-id", "Optional source bot ID to scope an added rule (default *)"), Opt::text("remove", "rule-id", "Remove an allowlist rule by id")])),
                ("whole-computer", Node::leaf("Turn whole-computer file access on or off for this node", "botkins node whole-computer <on|off>", whole_computer)),
                ("setup", Node::leaf("Set this computer up as a node host with a name", "botkins node setup --name <name>", setup)
                    .options(vec![Opt::text("name", "name", "The name shown for this node host on your other computers")])),
                ("rename", Node::leaf("Rename this node host", "botkins node rename <name>", rename)),
                ("pause", Node::leaf("Pause incoming node host requests and kill running operations immediately", "botkins node pause", pause)),
                ("resume", Node::leaf("Resume incoming node host requests", "botkins node resume", resume)),
                ("share", Node::leaf("Share a project folder from this node host", "botkins node share <project>", share)),
                ("unshare", Node::leaf("Stop sharing a project folder from this node host", "botkins node unshare <project>", unshare)),
                ("revoke", Node::leaf("Revoke one node host grant by id, or all grants with --all", "botkins node revoke [<grant-id>] [--all] [--yes]", revoke)
                    .options(vec![Opt::flag("all", "Revoke every saved node host grant"), Opt::flag("yes", "Do not ask first")])),
                ("disconnect", Node::leaf("Disconnect this computer from acting as a node host", "botkins node disconnect [--yes]", disconnect)
                    .options(vec![Opt::flag("yes", "Do not ask first")])
                    .details("Cancels in-flight node jobs, turns off node hosting, and disconnects this host from the profile directory. Local bots, chats and project files stay on this computer.")),
                ("convert", Node::leaf("Convert this full Botkins host into a Node host (move, keep, or delete local bots safely)", "botkins node convert [--name <name>] [--all <move|keep|delete>] [--target <host>] [--bot <spec>] [--share <project>] [--confirm-delete <phrase>] [--dry-run] [--resume] [--undo] [--yes]", convert)
                    .options(vec![Opt::text("name", "name", "Node host name shown on your other computers"), Opt::text("all", "move|keep|delete", "Apply the same action to every local bot"), Opt::text("target", "host", "Destination same-owner host name or id for --all move or --bot <bot>=move"), Opt::many("bot", "spec", "Per-bot action: <bot>=move[:<host>]|keep|delete (repeat per bot)"), Opt::many("share", "project", "Project name or id whose folder to share from this node"), Opt::text("confirm-delete", "phrase", "Type DELETE to confirm deleting bots in non-interactive mode"), Opt::flag("dry-run", "Inspect and print the conversion plan without making any changes"), Opt::flag("resume", "Resume an interrupted conversion without duplicating already-moved bots"), Opt::flag("undo", "Restore this computer from the latest local conversion backup snapshot"), Opt::flag("yes", "Run non-interactively without prompting")])
                    .details("Takes a local backup snapshot first, moves chosen bots with verify-before-delete and routine de-duplication, keeps chosen bots as shared bots, and enables Node host mode. Vault secrets stay encrypted on this computer. Phone pairing survives.")),
                ("remote", Node::leaf("Control another same-owner node host remotely (status, pause, resume, share, unshare, revoke, rename, disconnect)", "botkins node remote <host-id> <status|pause|resume|share|unshare|revoke|rename|disconnect> [<arg>] [--yes]", remote)
                    .options(vec![Opt::flag("yes", "Do not ask for local confirmation before sending the request")])
                    .details("Owner-only remote node management over host-to-host encryption. Never available to team members or phones. Mutating actions follow the node host's trusted-device approval model.")),
            ])
                .details("A node host runs Botkins on a remote or second computer and offers scoped file, shell, computer-control and notification operations to your other Botkins hosts. Policy and grants are enforced on this node.")),
    ]
}

/// `String(value ?? "")` without control characters, for text of this command line's own.
fn clean(text: &str) -> String {
    plain(Some(&Value::from(text)))
}

/// The value under a key, cleaned.
fn part(value: &Value, key: &str) -> String {
    plain(get(value, key))
}

/// A line about what is going to happen, unless a program reads the output.
fn warn(context: &mut Context, line: &str) {
    if !context.json {
        context.err(line);
    }
}

fn since(time: Option<&Value>) -> String {
    time.map_or_else(|| "never".to_owned(), ago_now)
}

fn format_approvals(list: &Value) -> String {
    let list = items(Some(list));
    if list.is_empty() {
        return "No pending node host approvals.".to_owned();
    }
    let rows: Vec<Vec<String>> = list
        .iter()
        .map(|item| {
            let (bot, host) = (get(item, "sourceBotName"), get(item, "sourceHostName"));
            let from = if yes(bot) && yes(host) {
                clean(&format!("{} on {}", show(bot), show(host)))
            } else if yes(bot) {
                plain(bot)
            } else if yes(host) {
                plain(host)
            } else {
                "Remote".to_owned()
            };
            let operation = if yes(get(item, "operation")) { part(item, "operation") } else { "node".to_owned() };
            vec![part(item, "id"), from, operation, part(item, "title")]
        })
        .collect();
    table(&["REQUEST", "FROM", "OPERATION", "TITLE"], &rows)
}

fn format_audit(entries: &[Value]) -> String {
    if entries.is_empty() {
        return "No node audit log entries yet.".to_owned();
    }
    let rows: Vec<Vec<String>> = entries
        .iter()
        .map(|entry| {
            let (bot, host) = (get(entry, "sourceBotName"), get(entry, "sourceHostName"));
            let from = if yes(bot) && yes(host) {
                clean(&format!("{}@{}", show(bot), show(host)))
            } else if yes(bot) {
                plain(bot)
            } else {
                "Bot".to_owned()
            };
            let args = if yes(get(entry, "argsSummary")) { get(entry, "argsSummary") } else { get(entry, "resourceName") };
            let exit = match get(entry, "exitCode") {
                Some(code) if !code.is_null() => js::string(code),
                _ if yes(get(entry, "error")) => js::head(&part(entry, "error"), 40).to_owned(),
                _ => String::new(),
            };
            let args = if yes(args) { plain(args) } else { String::new() };
            vec![since(get(entry, "time")), part(entry, "status"), from, part(entry, "operation"), js::head(&args, 60).to_owned(), exit]
        })
        .collect();
    table(&["TIME", "STATUS", "FROM", "OPERATION", "ARGS", "EXIT"], &rows)
}

fn audit_text(entries: &Value) -> String {
    format_audit(items(Some(entries)))
}

fn format_status(status: &Value) -> String {
    if !yes(get(status, "enabled")) {
        return "Node host is off. Run `botkins node setup --name <name>` to set this computer up as a node host.".to_owned();
    }
    let state = if yes(get(status, "paused")) { "Paused" } else { "Online" };
    let shared = if filled(get(status, "sharedProjects")) {
        items(get(status, "sharedProjects"))
            .iter()
            .map(|project| format!("{} ({})", part(project, "name"), part(project, "folder")))
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        "none".to_owned()
    };
    let last = match get(status, "lastCompleted") {
        Some(last) if yes(Some(last)) => {
            let time = if yes(get(last, "finishedAt")) { get(last, "finishedAt") } else { get(last, "at") };
            format!(
                "{} on {} · {} ({}) · {}",
                part(last, "sourceBotName"),
                part(last, "sourceHostName"),
                part(last, "operation"),
                part(last, "resourceName"),
                since(time)
            )
        }
        _ => "none yet".to_owned(),
    };
    let policy = get(status, "execPolicy");
    let mode = if yes(field(policy, "mode")) { plain(field(policy, "mode")) } else { "ask".to_owned() };
    let allowed = length(field(policy, "allowlist"));
    let rules = if allowed > 0 { format!(" ({allowed} allowlist {})", if allowed == 1 { "rule" } else { "rules" }) } else { String::new() };
    let row = |name: &str, value: String| vec![name.to_owned(), value];
    let rows = vec![
        row("Node host", format!("{} · {state}", part(status, "name"))),
        row("Exec policy", mode + &rules),
        row("Whole computer", if yes(get(status, "wholeComputer")) { "enabled" } else { "off (shared folders only)" }.to_owned()),
        row("Shared folders", shared),
        row("Pending approvals", length(get(status, "pendingApprovals")).to_string()),
        row("Grants", length(get(status, "grants")).to_string()),
        row("Last completed", last),
    ];
    let shown = table(&["", ""], &rows);
    let mut lines = vec![shown.split('\n').skip(1).collect::<Vec<_>>().join("\n")];
    if filled(get(status, "pendingApprovals")) {
        lines.extend([String::new(), "Pending approvals:".to_owned(), format_approvals(get(status, "pendingApprovals").unwrap_or(&Value::Null))]);
    }
    if filled(get(status, "grants")) {
        let rows: Vec<Vec<String>> = items(get(status, "grants"))
            .iter()
            .map(|grant| {
                vec![
                    part(grant, "id"),
                    part(grant, "sourceBotName"),
                    part(grant, "sourceHostName"),
                    part(grant, "operation"),
                    part(grant, "resourceName"),
                    if string(get(grant, "scope")) == Some("always") { "always" } else { "today" }.to_owned(),
                ]
            })
            .collect();
        lines.extend([String::new(), "Grants:".to_owned(), table(&["GRANT", "BOT", "HOST", "OPERATION", "RESOURCE", "SCOPE"], &rows)]);
    }
    if filled(get(status, "auditLog")) {
        let log = items(get(status, "auditLog"));
        lines.extend([String::new(), "Recent audit log:".to_owned(), format_audit(&log[..log.len().min(10)])]);
    }
    let snapshot = field(get(status, "conversion"), "snapshot");
    if yes(snapshot) {
        lines.extend([String::new(), format!("Backup snapshot available for undo: {}", plain(field(snapshot, "path")))]);
    }
    lines.join("\n")
}

/// Where a bot of a plan or a job ends up.
fn destination(item: &Value, removed: &str) -> String {
    match string(get(item, "action")) {
        Some("move") => {
            let name = if yes(get(item, "targetHostName")) { get(item, "targetHostName") } else { get(item, "targetHostId") };
            if yes(name) { plain(name) } else { String::new() }
        }
        Some("keep") => "this node (shared)".to_owned(),
        _ => removed.to_owned(),
    }
}

fn format_plan(plan: &Value) -> String {
    let rows: Vec<Vec<String>> = items(get(plan, "botPlans"))
        .iter()
        .map(|item| {
            vec![
                part(item, "botName"),
                part(item, "action"),
                destination(item, "removed after snapshot"),
                show_or(get(item, "chatCount"), "0"),
                show_or(get(item, "routineCount"), "0"),
                show_or(get(item, "panelCount"), "0"),
            ]
        })
        .collect();
    let counts = get(plan, "counts");
    let count = |key: &str| show(field(counts, key));
    let mut lines = vec![
        format!("Node host name: {}", part(plan, "nodeName")),
        format!("Backup snapshot folder: {}", part(plan, "snapshotDir")),
        String::new(),
        table(&["BOT", "ACTION", "DESTINATION", "CHATS", "ROUTINES", "PANELS"], &rows),
        String::new(),
        format!(
            "Summary: {} moving, {} kept locally, {} deleting · {} chats & {} routines moving · {} vault secrets left encrypted locally.",
            count("moveBots"),
            count("keepBots"),
            count("deleteBots"),
            count("chatsMoving"),
            count("routinesMoving"),
            count("vaultEntriesLeftBehind")
        ),
    ];
    for (key, mark) in [("warnings", "Note: "), ("errors", "Error: ")] {
        if filled(get(plan, key)) {
            lines.push(String::new());
            lines.extend(items(get(plan, key)).iter().map(|line| format!("{mark}{}", plain(Some(line)))));
        }
    }
    lines.join("\n")
}

fn format_conversion(result: &Value) -> String {
    let Some(job) = get(result, "job").filter(|job| yes(Some(job))) else { return "Conversion finished.".to_owned() };
    let node = get(result, "nodeHost");
    let state = if yes(field(node, "online")) {
        "Online"
    } else if yes(field(node, "paused")) {
        "Paused"
    } else {
        "Not active"
    };
    let mut lines = vec![format!("Conversion {}: {} ({state})", part(job, "status"), part(job, "nodeName"))];
    if yes(get(job, "snapshotPath")) {
        lines.push(format!("Local backup snapshot: {}", part(job, "snapshotPath")));
    }
    if yes(get(job, "error")) {
        lines.push(format!("Stopped: {}", part(job, "error")));
    }
    if filled(get(job, "items")) {
        let rows: Vec<Vec<String>> = items(get(job, "items"))
            .iter()
            .map(|item| vec![part(item, "botName"), part(item, "action"), part(item, "stage"), destination(item, "deleted")])
            .collect();
        lines.extend([String::new(), table(&["BOT", "ACTION", "STAGE", "LOCATION"], &rows)]);
    }
    if string(get(job, "status")) == Some("completed") && yes(get(job, "snapshotPath")) {
        lines.extend([String::new(), "To undo while the snapshot exists: botkins node convert --undo --yes".to_owned()]);
    }
    lines.join("\n")
}

fn status(context: &mut Context) -> Result<i32> {
    let answer = context.call("node.status", [])?;
    context.print_with(&answer, format_status);
    Ok(Exit::OK)
}

fn approvals(context: &mut Context) -> Result<i32> {
    let answer = context.call("node.approvals", [])?;
    context.print_with(&answer, format_approvals);
    Ok(Exit::OK)
}

fn approve(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("botkins node approve <request-id>"));
    }
    let target = js::trim(&context.args[0]).to_owned();
    let pending = context.call("node.approvals", [])?;
    let job = format!("node-job-{target}");
    let found = items(Some(&pending)).iter().find(|entry| {
        string(get(entry, "id")) == Some(target.as_str())
            || string(get(entry, "chatId")) == Some(target.as_str())
            || string(get(entry, "chatId")) == Some(job.as_str())
    });
    let Some(request) = found.filter(|entry| yes(Some(entry))) else {
        return Err(usage(format!("No pending node host approval matches {}. Run `botkins node approvals` to list them.", clean(&target))));
    };
    if !context.stdin.is_tty() || context.json {
        return Err(usage(
            "Approving a node host request requires an interactive terminal (TTY). Approve at a terminal, in the app window, or on a paired phone.",
        ));
    }
    let action = approval_action(context, request)?;
    let mut args = vec![get(request, "id").cloned().unwrap_or(Value::Null), json!({"action": action})];
    if action != "deny" {
        args.push(if yes(get(request, "review")) { json!({"agreed": true, "reviewed": true}) } else { json!({"agreed": true}) });
    }
    let result = context.call_with("chat.respond", args)?;
    context.print(&result, "Decision recorded.");
    Ok(Exit::OK)
}

fn audit(context: &mut Context) -> Result<i32> {
    let limit = context.opt("limit").map_or(50.0, js::parse_number);
    if !limit.is_finite() || limit <= 0.0 {
        return Err(usage("botkins node audit [--limit <count>]"));
    }
    let answer = context.call("node.audit", [number(limit.floor())])?;
    context.print_with(&answer, audit_text);
    Ok(Exit::OK)
}

/// `answer?.execPolicy?.mode || mode`, `answer?.name || name`: what the service says, else what was asked.
fn either(value: Option<&Value>, asked: &str) -> String {
    if yes(value) { plain(value) } else { clean(asked) }
}

fn one_word(context: &Context, help: &str) -> Result<String> {
    match context.args.as_slice() {
        [word] => Ok(word.clone()),
        _ => Err(usage(help)),
    }
}

fn policy(context: &mut Context) -> Result<i32> {
    let mode = js::trim(&one_word(context, "botkins node policy <deny|allowlist|ask|full>")?).to_lowercase();
    let answer = context.call("node.execMode", [json!(mode)])?;
    let said = format!("Exec policy set to {}.", either(field(get(&answer, "execPolicy"), "mode"), &mode));
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn allowlist(context: &mut Context) -> Result<i32> {
    let option = |context: &Context, name: &str| context.opt(name).filter(|word| !word.is_empty()).map(str::to_owned);
    let add = option(context, "add");
    let remove = option(context, "remove");
    if add.is_some() && remove.is_some() {
        return Err(usage("Use either --add or --remove, not both."));
    }
    if let Some(pattern) = add {
        let bot = option(context, "bot").unwrap_or_else(|| "*".to_owned());
        let answer = context.call("node.allowlist.add", [json!(pattern), json!(bot)])?;
        let said = format!("Added allowlist rule \"{}\" for {}.", clean(&pattern), clean(&bot));
        context.print(&answer, said);
        return Ok(Exit::OK);
    }
    if let Some(rule) = remove {
        let answer = context.call("node.allowlist.remove", [json!(rule)])?;
        let said = format!("Removed allowlist rule {}.", clean(&rule));
        context.print(&answer, said);
        return Ok(Exit::OK);
    }
    let answer = context.call("node.status", [])?;
    let rules = field(get(&answer, "execPolicy"), "allowlist").filter(|rules| !rules.is_null()).cloned().unwrap_or_else(|| json!([]));
    context.print_with(&rules, |rules| {
        if length(Some(rules)) == 0 {
            return "No shell allowlist rules configured.".to_owned();
        }
        let rows: Vec<Vec<String>> = items(Some(rules))
            .iter()
            .map(|rule| {
                let bot = if yes(get(rule, "botId")) { part(rule, "botId") } else { "*".to_owned() };
                vec![part(rule, "id"), bot, part(rule, "pattern")]
            })
            .collect();
        table(&["ID", "BOT", "PATTERN"], &rows)
    });
    Ok(Exit::OK)
}

fn whole_computer(context: &mut Context) -> Result<i32> {
    let help = "botkins node whole-computer <on|off>";
    let word = js::trim(&one_word(context, help)?).to_lowercase();
    if word != "on" && word != "off" {
        return Err(usage(help));
    }
    let enabled = word == "on";
    let answer = context.call("node.wholeComputer", [json!(enabled)])?;
    context.print(&answer, if enabled { "Whole-computer file access enabled on this node." } else { "Whole-computer file access turned off." });
    Ok(Exit::OK)
}

fn setup(context: &mut Context) -> Result<i32> {
    let name = js::trim(&clean(context.opt("name").unwrap_or(""))).to_owned();
    if name.is_empty() {
        return Err(usage("botkins node setup --name <name>"));
    }
    let answer = context.call("node.setup", [json!(name)])?;
    let said = format!("Node host set up as {} (Online).", either(get(&answer, "name"), &name));
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn rename(context: &mut Context) -> Result<i32> {
    let help = "botkins node rename <name>";
    let name = js::trim(&clean(&one_word(context, help)?)).to_owned();
    if name.is_empty() {
        return Err(usage(help));
    }
    let answer = context.call("node.rename", [json!(name)])?;
    let said = format!("Renamed node host to {}.", either(get(&answer, "name"), &name));
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn paused(context: &mut Context, pause: bool) -> Result<i32> {
    let answer = context.call("node.pause", [json!(pause)])?;
    let said = format!("Node host {} is {}.", either(get(&answer, "name"), ""), if pause { "paused" } else { "online" });
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn pause(context: &mut Context) -> Result<i32> {
    paused(context, true)
}

fn resume(context: &mut Context) -> Result<i32> {
    paused(context, false)
}

fn sharing(context: &mut Context, on: bool, help: &str, words: &str) -> Result<i32> {
    let project = one_word(context, help)?;
    let answer = context.call("node.share", [json!(project), json!(on)])?;
    let said = format!("{words} folder for project {}.", either(field(get(&answer, "project"), "name"), &project));
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn share(context: &mut Context) -> Result<i32> {
    sharing(context, true, "botkins node share <project>", "Sharing")
}

fn unshare(context: &mut Context) -> Result<i32> {
    sharing(context, false, "botkins node unshare <project>", "Stopped sharing")
}

fn revoke(context: &mut Context) -> Result<i32> {
    let help = "botkins node revoke [<grant-id>] [--all] [--yes]";
    let all = context.flag("all");
    if (all && !context.args.is_empty()) || (!all && context.args.len() != 1) {
        return Err(usage(help));
    }
    // An empty id is no id to the sentences, and is still sent.
    let id = (!all).then(|| context.args[0].clone());
    let named = id.as_deref().filter(|id| !id.is_empty()).map(clean);
    warn(
        context,
        &match &named {
            Some(id) => format!("This revokes node host grant {id}. Future requests for that operation will ask again."),
            None => "This revokes all saved node host grants. Future requests will ask again.".to_owned(),
        },
    );
    let question = named.as_ref().map_or_else(|| "Revoke all node host grants?".to_owned(), |id| format!("Revoke node host grant {id}?"));
    if !confirm(context, &question)? {
        context.note("Grants kept.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("node.revoke", [id.map_or(Value::Null, Value::from)])?;
    let said = named.map_or_else(|| "Revoked all node host grants.".to_owned(), |id| format!("Revoked grant {id}."));
    context.print(&answer, said);
    Ok(Exit::OK)
}

fn disconnect(context: &mut Context) -> Result<i32> {
    warn(context, "This disconnects this computer as a node host and stops serving remote node requests.");
    if !confirm(context, "Disconnect this node host?")? {
        context.note("Still connected.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("node.disconnect", [])?;
    context.print(&answer, "Disconnected node host.");
    Ok(Exit::OK)
}

/// The computer a word names, by its id or its name.
fn named_target<'a>(word: &str, targets: &[&'a Value]) -> Option<&'a Value> {
    let lower = word.to_lowercase();
    targets
        .iter()
        .find(|host| string(get(host, "serverId")) == Some(word))
        .or_else(|| targets.iter().find(|host| either_text(get(host, "name")).to_lowercase() == lower))
        .copied()
}

/// `String(value || "")`.
fn either_text(value: Option<&Value>) -> String {
    if yes(value) { show(value) } else { String::new() }
}

/// The id of the computer a word names, else the word itself; nothing for no word.
fn target_host(word: &str, targets: &[&Value]) -> Value {
    if word.is_empty() {
        return Value::from("");
    }
    let trimmed = js::trim(word);
    named_target(trimmed, targets).map_or_else(|| Value::from(trimmed), |host| get(host, "serverId").cloned().unwrap_or(Value::Null))
}

/// `--bot <bot>=<move:host|keep|delete>`, once for each bot.
fn bot_specs(specs: &[&str], bots: &[Value], targets: &[&Value]) -> Result<Vec<Map>> {
    let mut actions = Vec::new();
    for spec in specs {
        let Some((word, rest)) = spec.split_once('=').filter(|(word, _)| !word.is_empty()) else {
            return Err(usage("Use --bot <bot>=<move:host|keep|delete>."));
        };
        let word = js::trim(word);
        let lower = word.to_lowercase();
        let bot = bots
            .iter()
            .find(|bot| string(get(bot, "id")) == Some(word))
            .or_else(|| bots.iter().find(|bot| either_text(get(bot, "name")).to_lowercase() == lower))
            .ok_or_else(|| usage(format!("Unknown bot: {}", clean(word))))?;
        let mut parts = js::trim(rest).split(':');
        let raw = parts.next().unwrap_or("");
        let target = parts.next().unwrap_or("");
        let action = js::trim(raw).to_lowercase();
        if !matches!(action.as_str(), "move" | "keep" | "delete") {
            return Err(usage(format!("Bot action must be move, keep, or delete (got {}).", clean(raw))));
        }
        let mut entry = Map::new();
        if let Some(id) = get(bot, "id") {
            entry.insert("botId".into(), id.clone());
        }
        entry.insert("action".into(), json!(action));
        if action == "move" && !target.is_empty() {
            let host = named_target(js::trim(target), targets)
                .map_or_else(|| Value::from(js::trim(target)), |host| get(host, "serverId").cloned().unwrap_or(Value::Null));
            if yes(Some(&host)) {
                entry.insert("targetHostId".into(), host);
            }
        }
        actions.push(entry);
    }
    Ok(actions)
}

fn completed(result: &Value) -> i32 {
    if string(field(get(result, "job"), "status")) == Some("completed") { Exit::OK } else { Exit::FAILED }
}

fn convert_undo(context: &mut Context) -> Result<i32> {
    warn(context, "This restores this computer from its local conversion backup snapshot (phone pairing and vault stay intact).");
    if !confirm(context, "Undo the node host conversion?")? {
        context.note("Conversion kept.");
        return Ok(Exit::FAILED);
    }
    let undone = context.call("node.convert.undo", [])?;
    context.print_with(&undone, |answer| {
        let mut said = format!(
            "Restored {} bot(s) and {} chat(s) from snapshot {}.",
            show(get(answer, "restoredBots")),
            show(get(answer, "restoredChats")),
            part(answer, "snapshotId")
        );
        if filled(get(answer, "pausedToPreventDupes")) {
            said += &format!("\nPaused {} routine(s) because their target host was unreachable during rollback.", length(get(answer, "pausedToPreventDupes")));
        }
        said
    });
    Ok(Exit::OK)
}

fn convert(context: &mut Context) -> Result<i32> {
    if context.flag("undo") {
        return convert_undo(context);
    }
    if context.flag("resume") {
        let result = context.call("node.convert.run", [json!({"resume": true})])?;
        context.print_with(&result, format_conversion);
        return Ok(completed(&result));
    }

    let inspected = context.call("node.convert.inspect", [])?;
    let bots = items(get(&inspected, "bots")).to_vec();
    let targets: Vec<&Value> = items(get(&inspected, "targets")).iter().filter(|host| yes(get(host, "online")) && !yes(get(host, "unavailable"))).collect();
    let option = |context: &Context, name: &str| context.opt(name).filter(|word| !word.is_empty()).map(str::to_owned);
    let suggested = get(&inspected, "suggestedName").filter(|name| yes(Some(name)));
    let node_name = match option(context, "name") {
        Some(name) => clean(&name),
        None => suggested.map_or_else(|| "Node Host".to_owned(), |name| plain(Some(name))),
    };
    let node_name = js::trim(&node_name).to_owned();
    let shared = get(&inspected, "shared");

    let mut projects = Vec::new();
    for wanted in context.options.many("share") {
        let lower = wanted.to_lowercase();
        let found = items(field(field(shared, "projects"), "items"))
            .iter()
            .find(|project| string(get(project, "id")) == Some(wanted) || either_text(get(project, "name")).to_lowercase() == lower)
            .ok_or_else(|| usage(format!("Unknown project to share: {}", clean(wanted))))?;
        projects.push(get(found, "id").cloned().unwrap_or(Value::Null));
    }

    let default_target = target_host(option(context, "target").as_deref().unwrap_or(""), &targets);
    let mut same_for_all = None;
    if let Some(all) = option(context, "all") {
        let action = js::trim(&all).to_lowercase();
        if !matches!(action.as_str(), "move" | "keep" | "delete") {
            return Err(usage("--all must be move, keep, or delete."));
        }
        let mut entry = Map::new();
        entry.insert("action".into(), json!(action));
        if action == "move" && yes(Some(&default_target)) {
            entry.insert("targetHostId".into(), default_target.clone());
        }
        same_for_all = Some(Value::Object(entry));
    }

    let mut actions = bot_specs(&context.options.many("bot"), &bots, &targets)?;
    for entry in &mut actions {
        if entry.get("action") == Some(&json!("move")) && !yes(entry.get("targetHostId")) && yes(Some(&default_target)) {
            entry.insert("targetHostId".into(), default_target.clone());
        }
    }

    let non_interactive =
        context.flag("yes") || option(context, "all").is_some() || !actions.is_empty() || context.flag("dry-run") || context.json || !context.stdin.is_tty();

    if !non_interactive && !bots.is_empty() {
        warn(
            context,
            &format!(
                "Found {} local bot(s), {} wiki page(s), and {} vault entry(ies).",
                bots.len(),
                show_or(field(field(shared, "wiki"), "pageCount"), "0"),
                show_or(field(field(shared, "vault"), "count"), "0")
            ),
        );
        if targets.is_empty() {
            warn(context, "No other same-owner hosts are currently online (you can still Keep locally or Delete).");
        } else {
            let list: Vec<String> = targets.iter().map(|host| format!("{} ({})", part(host, "name"), part(host, "serverId"))).collect();
            warn(context, &format!("Online same-owner hosts: {}", list.join(", ")));
        }
        actions.clear();
        for bot in &bots {
            let question = format!(
                "Bot \"{}\" ({} chats, {} routines) — [m]ove, [k]eep locally, or [d]elete? [k] ",
                part(bot, "name"),
                show(get(bot, "chatCount")),
                show(get(bot, "routineCount"))
            );
            let answer = js::trim(&ask(context, &question, false)?).to_lowercase();
            let action = if answer.starts_with('m') {
                "move"
            } else if answer.starts_with('d') {
                "delete"
            } else {
                "keep"
            };
            let mut entry = Map::new();
            if let Some(id) = get(bot, "id") {
                entry.insert("botId".into(), id.clone());
            }
            entry.insert("action".into(), json!(action));
            if action == "move" {
                let Some(first) = targets.first() else {
                    return Err(usage(format!("No online destination host is available to move {}.", part(bot, "name"))));
                };
                let first_id = get(first, "serverId").cloned().unwrap_or(Value::Null);
                let host = if targets.len() == 1 {
                    first_id
                } else {
                    let question = format!("Destination host name or id for \"{}\" [{}]: ", part(bot, "name"), part(first, "name"));
                    let chosen = js::trim(&ask(context, &question, false)?).to_owned();
                    let word = if chosen.is_empty() { show(Some(&first_id)) } else { chosen };
                    target_host(&word, &targets)
                };
                if yes(Some(&host)) {
                    entry.insert("targetHostId".into(), host);
                }
            }
            actions.push(entry);
        }
    }

    let mut confirmed = js::trim(&clean(context.opt("confirm-delete").unwrap_or(""))).to_owned();
    let mut input = Map::new();
    input.insert("nodeName".into(), json!(node_name));
    if let Some(same) = same_for_all {
        input.insert("sameForAll".into(), same);
    }
    if !actions.is_empty() {
        input.insert("botActions".into(), Value::Array(actions.into_iter().map(Value::Object).collect()));
    }
    if !projects.is_empty() {
        input.insert("sharedProjects".into(), Value::Array(projects));
    }
    if !confirmed.is_empty() {
        input.insert("confirmDelete".into(), json!(confirmed));
    }

    let plan = context.call("node.convert.plan", [Value::Object(input.clone())])?;
    let valid = yes(get(&plan, "valid"));
    if context.flag("dry-run") || !valid {
        context.print_with(&plan, format_plan);
        return Ok(if valid { Exit::OK } else { Exit::FAILED });
    }

    if yes(get(&plan, "requiresDeleteConfirmation")) && !yes(get(&plan, "deleteConfirmed")) {
        if context.json || !context.stdin.is_tty() {
            return Err(usage("Deleting bots requires --confirm-delete DELETE."));
        }
        warn(context, &format_plan(&plan));
        let typed = js::trim(&ask(context, "Type DELETE to confirm deleting the selected bot(s): ", false)?).to_owned();
        if typed != "DELETE" {
            context.note("Conversion cancelled.");
            return Ok(Exit::FAILED);
        }
        confirmed = typed;
    } else if !context.flag("yes") {
        warn(context, &format_plan(&plan));
        if !confirm(context, "Take a local backup snapshot and convert this computer to a Node host?")? {
            context.note("Conversion cancelled.");
            return Ok(Exit::FAILED);
        }
    }

    if !confirmed.is_empty() {
        input.insert("confirmDelete".into(), json!(confirmed));
    }
    let result = context.call("node.convert.run", [Value::Object(input)])?;
    context.print_with(&result, format_conversion);
    Ok(completed(&result))
}

fn remote(context: &mut Context) -> Result<i32> {
    let help = "botkins node remote <host-id> <status|pause|resume|share|unshare|revoke|rename|disconnect> [<arg>] [--yes]";
    if !(2..=3).contains(&context.args.len()) {
        return Err(usage(help));
    }
    let host = context.args[0].clone();
    let action = js::trim(&context.args[1]).to_lowercase();
    let arg = context.args.get(2).cloned();
    if action == "status" {
        if arg.is_some() {
            return Err(usage("botkins node remote <host-id> status"));
        }
        let answer = context.call("node.remote.status", [json!(host)])?;
        context.print_with(&answer, |answer| format_status(get(answer, "nodeHost").unwrap_or(&Value::Null)));
        return Ok(Exit::OK);
    }
    if !matches!(action.as_str(), "pause" | "resume" | "share" | "unshare" | "revoke" | "rename" | "disconnect") {
        return Err(usage("Action must be status, pause, resume, share, unshare, revoke, rename, or disconnect."));
    }
    let word = arg.filter(|word| !word.is_empty());
    let mut params = Map::new();
    match action.as_str() {
        "share" | "unshare" => {
            let Some(word) = word else { return Err(usage(format!("botkins node remote <host-id> {action} <project-id>"))) };
            params.insert("projectId".into(), json!(word));
        }
        "rename" => {
            let Some(word) = word else { return Err(usage("botkins node remote <host-id> rename <name>")) };
            params.insert("name".into(), json!(word));
        }
        "revoke" => {
            if let Some(word) = word {
                params.insert("grantId".into(), json!(word));
            }
        }
        _ => {}
    }
    if action == "disconnect" && !confirm(context, &format!("Disconnect remote node host {}?", clean(&host)))? {
        context.note("Still connected.");
        return Ok(Exit::FAILED);
    }
    let answer = context.call("node.remote.control", [json!(host), json!(action), Value::Object(params)])?;
    let said = format!("Remote node {}: {} completed.", either(get(&answer, "hostName"), &host), clean(&action));
    context.print(&answer, said);
    Ok(Exit::OK)
}
