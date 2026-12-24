//! The commands of `desktop/cli/commands/service.mjs`.

use std::{
    collections::BTreeMap,
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::Command,
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::system::this_program,
    context::Context,
    input::confirm,
    jsv::{field, get, items, join, length, number, safe, show, yes},
    output::{CliError, Exit, Paint, Result, duration, pad_end, table, usage},
    shared::node_error,
};
use bk_base::{Map, Value, js, json};
use bk_service::reach::{in_bot_shell, launched_by_app};
use regex::Regex;

/// The commands of `cli/commands/service.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("serve", Node::leaf("Run the Botkins service in the foreground (what the service unit runs)", "botkins serve [--trial]", serve)
                .options(vec![Opt::flag("trial", "A run on a folder of its own: no key store, nothing announced, nothing sent through the relay")])
                .details("Stops on Ctrl-C or SIGTERM. To keep it running across restarts, install it as a service: `botkins service install`.")),
        ("status", Node::leaf("Show whether the service runs, and what it is doing", "botkins status", status)),
        ("logs", Node::leaf("Show the service's log", "botkins logs [-f] [-n <lines>]", logs)
                .options(vec![Opt::flag("follow", "Keep showing new lines as they come").short('f'), Opt::text("lines", "count", "How many of the last lines to show (50)").short('n')])),
        ("doctor", Node::leaf("Check this computer and the service, and say what to fix", "botkins doctor", super::doctor::doctor)
                .details("Checks the data folder's permissions, the config, the control socket, the phone link's port, the install folder of the whole computer's service, the installed service's files, whether the relay can be reached, each provider's sign-in, and event-loop stalls of 1 s or more (a sleep of the computer is not counted; `--json` has the minute-by-minute delays and the sentinel's last pass). Exits 1 when something needs fixing.")),
        ("stop", Node::leaf("Stop a service started by hand with `botkins serve`", "botkins stop [--yes]", stop)
                .options(vec![Opt::flag("yes", "Don't ask first").short('y')])
                .details("Stops the entire Botkins host service (not a chat or worker). A service installed with `botkins service install` is stopped with `botkins service stop`, so its service manager doesn't start it again. To stop a running chat turn, use `botkins chats stop <chat>`. To stop a subagent or teammate worker, use `botkins workers stop <id>`.")),
    ]
}

/// What a command says when the app's own launcher ran it and the app is not running: the app is not a service to start.
pub(super) const OPEN_THE_APP: &str = "The Botkins app is not running. Open it.";

/// The host's program: `BOTKINS_HOST_BIN`, else `botkins-host` beside this one.
fn host_program(context: &Context) -> Result<PathBuf> {
    if let Some(named) = context.env.get_nonempty("BOTKINS_HOST_BIN") {
        return Ok(PathBuf::from(named));
    }
    Ok(this_program()?.with_file_name("botkins-host"))
}

/// Becomes the host, so that the service manager sees one process.
fn serve(context: &mut Context) -> Result<i32> {
    let program = host_program(context)?;
    let trial = context.flag("trial") || context.env.get("BOTKINS_TRIAL") == Some("1");
    let mut host = Command::new(&program);
    host.arg("--root").arg(&context.paths.root).arg("serve");
    // The host takes a folder that is named for a trial's unless it is told that it isn't one.
    host.arg(if trial { "--trial" } else { "--live" });
    host.arg("--socket").arg(&context.paths.socket).env_clear().envs(&context.env.0).env("BOTKINS_SOCKET", &context.paths.socket);
    // Everything the service writes is its user's own.
    // SAFETY: `umask` only sets this process's mask and cannot fail.
    unsafe { libc::umask(0o077) };
    let error = host.exec();
    Err(CliError::new(format!("The Botkins host can't be started ({}): {error}.", program.display())))
}

/// A section of the status the text reads from; the words of JavaScript when it isn't there.
fn section<'a>(status: &'a Value, name: &str, first: &str) -> Result<&'a Value> {
    match get(status, name) {
        None => Err(CliError::new(format!("Cannot read properties of undefined (reading '{first}')"))),
        Some(Value::Null) => Err(CliError::new(format!("Cannot read properties of null (reading '{first}')"))),
        Some(value) => Ok(value),
    }
}

fn status_text(status: &Value, color: Paint) -> Result<String> {
    let relay = section(status, "relay", "enabled")?;
    let relay_words = if !yes(get(relay, "enabled")) {
        "off".to_owned()
    } else if yes(get(relay, "connected")) {
        "connected".to_owned()
    } else if yes(get(relay, "problem")) {
        format!("on, not connected ({})", show(get(relay, "problem")))
    } else {
        "on, not connected".to_owned()
    };
    let node = get(status, "node").filter(|node| !node.is_null()).map_or_else(String::new, |node| format!(", Node.js {}", js::string(node)));
    let uptime = number(get(status, "uptimeSeconds"));
    let title = format!(
        "{}  {} for {}  (pid {}{node}, {})",
        color.bold(&format!("Botkins {}", show(get(status, "version")))),
        color.green("running"),
        if uptime.is_finite() { duration(uptime as i64) } else { "NaNd NaNh".to_owned() },
        show(get(status, "pid")),
        show(get(status, "platform"))
    );

    let link = section(status, "link", "enabled")?;
    let phone = if !yes(get(link, "enabled")) {
        "off".to_owned()
    } else if yes(get(link, "listening")) {
        let addresses = items(get(link, "addresses"));
        let addresses = if addresses.is_empty() { String::new() } else { format!("  ({})", join(addresses, ", ")) };
        format!("“{}” on port {}{addresses}", show(get(link, "name")), show(get(link, "port")))
    } else {
        "on, not listening (see `botkins logs`)".to_owned()
    };
    let pairing = if yes(get(link, "pairing")) { "  (a pairing code is open)" } else { "" };
    let row = |name: &str, value: String| vec![name.to_owned(), value];
    let mut rows = vec![
        row("Phone link", phone),
        row("Relay", relay_words),
        row("Devices", format!("{} paired, {} connected{pairing}", show(get(link, "devices")), show(get(link, "connected")))),
    ];
    if let Some(node) = get(status, "nodeHost").filter(|node| yes(get(node, "enabled"))) {
        rows.push(row("Node host", format!("“{}” · {}", show(get(node, "name")), if yes(get(node, "paused")) { "Paused" } else { "Online" })));
        let shared = items(get(node, "sharedProjects"));
        let names: Vec<Value> = shared.iter().map(|project| get(project, "name").cloned().unwrap_or(Value::Null)).collect();
        rows.push(row("Shared folders", if names.is_empty() { "none".to_owned() } else { join(&names, ", ") }));
        if let Some(last) = get(node, "lastCompleted").filter(|last| yes(Some(last))) {
            rows.push(row(
                "Last node job",
                format!(
                    "{} on {} · {} ({})",
                    show(get(last, "sourceBotName")),
                    show(get(last, "sourceHostName")),
                    show(get(last, "operation")),
                    show(get(last, "resourceName"))
                ),
            ));
        }
    }
    if yes(get(status, "unified")) {
        let paired = length(get(status, "hosts"));
        rows.push(row("View", format!("Unified ({paired} paired computer{})", if paired == 1 { "" } else { "s" })));
    } else if let Some(using) = get(status, "using").filter(|using| yes(Some(using))) {
        rows.push(row("View", format!("Focused on {} ({})", safe(get(using, "name")), safe(get(using, "state")))));
    }
    let workspace = section(status, "workspace", "bots")?;
    let mut work = format!("{} bots, {} chats, {} routines", show(get(workspace, "bots")), show(get(workspace, "chats")), show(get(workspace, "routines")));
    if yes(get(workspace, "working")) {
        work += &format!(", {} working", show(get(workspace, "working")));
    }
    if yes(get(workspace, "waiting")) {
        work += &format!(", {} waiting for an answer", show(get(workspace, "waiting")));
    }
    rows.push(row("Workspace", work));
    let vault = section(status, "vault", "locked")?;
    let secrets = if yes(get(vault, "locked")) {
        color.red("vault locked")
    } else {
        format!("wrapped by the {}", show(get(section(status, "secrets", "where")?, "where")))
    };
    rows.push(row("Secrets", secrets));
    rows.push(row("Memory", format!("{} MB", show(get(section(status, "memory", "rssMb")?, "rssMb")))));
    for problem in items(get(status, "disk")) {
        rows.push(row("Disk", color.red(&show(get(problem, "message")))));
    }
    if let Some(last) = field(get(status, "update"), "last").filter(|last| yes(Some(last))) {
        let (from, to) = (show(get(last, "from")), show(get(last, "to")));
        let said = if yes(get(last, "ok")) {
            let message = if yes(get(last, "message")) { format!(". {}", show(get(last, "message"))) } else { String::new() };
            format!("from {from} to {to}{message}")
        } else {
            get(last, "message")
                .filter(|message| !message.is_null())
                .map_or_else(|| format!("The update to {to} didn't finish, so {from} is back."), js::string)
        };
        rows.push(row("Last update", said));
    }
    rows.push(row("Data folder", show(get(status, "dataDir"))));
    let body = table(&["", ""], &rows).split('\n').skip(1).collect::<Vec<_>>().join("\n");
    Ok([title, String::new(), body].join("\n"))
}

fn status(context: &mut Context) -> Result<i32> {
    let answer = match context.call("status", []) {
        Ok(answer) => answer,
        Err(error) if error.is("NOT_RUNNING") => {
            let hint = if launched_by_app(&context_env(context)) {
                OPEN_THE_APP
            } else {
                "Start it with `botkins service start`, or `botkins serve` in another terminal."
            };
            let said = format!("Botkins is not running (data folder {}).\n{hint}", context.paths.root.display());
            context.print(&json!({"running": false, "dataDir": context.paths.root, "socket": context.paths.socket}), said);
            return Ok(Exit::NOT_RUNNING);
        }
        Err(error) => return Err(error),
    };
    if context.json {
        context.print(&answer, None::<String>);
    } else {
        let said = status_text(&answer, context.color)?;
        context.print(&answer, said);
    }
    Ok(Exit::OK)
}

/// The environment as `bk-service` reads it.
pub(super) fn context_env(context: &Context) -> BTreeMap<String, String> {
    context.env.0.iter().map(|(key, value)| (key.clone(), value.clone())).collect()
}

/// The last lines of the log file, for a service that isn't running.
fn tail_file(file: &Path, count: usize) -> Result<Vec<Value>> {
    if !file.exists() {
        return Ok(Vec::new());
    }
    let text = String::from_utf8_lossy(&std::fs::read(file).map_err(|error| CliError::new(node_error(&error, "open", Some(&file.display().to_string()))))?)
        .into_owned();
    let lines: Vec<&str> = text.split('\n').filter(|line| !line.is_empty()).collect();
    // (A count of 0 keeps every line: `slice(-0)`.)
    let kept = if count == 0 { &lines[..] } else { &lines[lines.len().saturating_sub(count)..] };
    let pattern = Regex::new(r"^([^\s\x{feff}]+) ([0-9A-Za-z_]+)[\s\x{feff}]+([^\r\n\x{2028}\x{2029}]*)$").expect("a fixed pattern");
    Ok(kept
        .iter()
        .enumerate()
        .map(|(index, line)| {
            let (time, level, words) = pattern.captures(line).map_or(("", "info", *line), |found| {
                (found.get(1).map_or("", |m| m.as_str()), found.get(2).map_or("", |m| m.as_str()), found.get(3).map_or("", |m| m.as_str()))
            });
            json!({"n": index + 1, "time": time, "level": level, "text": words})
        })
        .collect())
}

fn show_entry(context: &mut Context, entry: &Value) {
    let level = show(get(entry, "level"));
    let padded = pad_end(&level, 5);
    let painted = if level == "error" { context.color.red(&padded) } else { padded };
    let line = format!("{} {painted} {}", show(get(entry, "time")), show(get(entry, "text")));
    context.line(entry, &line);
}

fn logs(context: &mut Context) -> Result<i32> {
    let count = context.opt("lines").map_or(50.0, js::parse_number);
    if !(count.fract() == 0.0 && (0.0..=100_000.0).contains(&count)) {
        return Err(CliError::exit("--lines takes a number from 0 to 100000.", Exit::USAGE, None));
    }
    let follow = context.flag("follow");
    let read = match context.call("logs.read", [json!({"tail": count as i64})]) {
        Ok(read) => read,
        Err(error) if error.is("NOT_RUNNING") => {
            // The service is stopped, so its log file is nobody's to hold: the last lines come from it.
            let entries = tail_file(&context.paths.log_file, count as usize)?;
            let file = context.paths.log_file.display().to_string();
            if follow {
                return Err(CliError::exit(
                    format!("Botkins is not running, so there is nothing to follow. Its last lines are in {file}."),
                    Exit::NOT_RUNNING,
                    Some("NOT_RUNNING"),
                ));
            }
            if context.json {
                context.print(&Value::Array(entries), None::<String>);
            } else if entries.is_empty() {
                context.note(&format!("Botkins is not running, and has no log yet ({file})."));
            } else {
                for entry in &entries {
                    show_entry(context, entry);
                }
            }
            return Ok(Exit::OK);
        }
        Err(error) => return Err(error),
    };
    if context.json && !follow {
        context.print(get(&read, "entries").unwrap_or(&Value::Null), None::<String>);
        return Ok(Exit::OK);
    }
    for entry in items(get(&read, "entries")) {
        show_entry(context, entry);
    }
    if !follow {
        return Ok(Exit::OK);
    }
    let mut after = get(&read, "next").cloned();
    loop {
        let mut asked = Map::new();
        if let Some(after) = &after {
            asked.insert("after".into(), after.clone());
        }
        asked.insert("wait".into(), json!(true));
        let more = match context.call("logs.read", [Value::Object(asked)]) {
            Ok(more) => more,
            Err(error) if error.is("NOT_RUNNING") => {
                context.note("The service stopped.");
                return Ok(Exit::OK);
            }
            Err(error) => return Err(error),
        };
        let Some(entries) = get(&more, "entries").and_then(Value::as_array) else {
            return Err(CliError::new("Cannot read properties of undefined (reading 'forEach')"));
        };
        for entry in entries {
            show_entry(context, entry);
        }
        after = get(&more, "next").cloned();
    }
}

fn stop(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage(
            "`botkins stop` stops the entire Botkins service and takes no arguments. To stop a chat turn, run `botkins chats stop <chat>`. To stop a worker, run `botkins workers stop <id>`.",
        ));
    }
    if in_bot_shell(&context_env(context)) {
        return Err(CliError::exit(
            "A bot cannot stop the Botkins service it is running in. To stop a chat turn, run `botkins chats stop <chat>`; to stop a worker, run `botkins workers stop <id>`.",
            Exit::FAILED,
            Some("BOT_SHELL_FORBIDDEN"),
        ));
    }
    if !confirm(context, "Stop the Botkins service?")? {
        return Ok(Exit::FAILED);
    }
    let answer = context.call("stop", [])?;
    context.print(&answer, "Botkins is stopping.");
    Ok(Exit::OK)
}
