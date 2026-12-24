//! `botkins doctor` (`examine` of `desktop/cli/commands/service.mjs`): what is wrong with this computer and the
//! service, and what to do about it. It works with the service stopped, and says more when it runs.

use std::{net::TcpListener, os::unix::fs::MetadataExt, path::Path, time::Duration};

use bk_base::{Map, Value, js, json};
use bk_care::web::{Net, Web, WebRequest};
use bk_service::{
    install::{install_layout, not_root_owned, not_root_owned_words},
    manager::{NOT_INSTALLED, Refreshed, Scope},
    reach::launched_by_app,
};

use crate::{
    commands::{
        service::{OPEN_THE_APP, context_env},
        system::{Said, manager, this_program, uid, user_name, wait},
    },
    config,
    context::Context,
    jsv::{field, get, items, join, show, show_or, string, yes},
    output::{CliError, Exit, Result},
};

/// One check's answer: ok `true` (fine), `false` (a problem to fix) or `null` (worth knowing).
fn check(name: &str, ok: impl Into<Value>, detail: impl Into<String>, fix: Option<String>) -> Value {
    let mut entry = Map::new();
    entry.insert("name".into(), json!(name));
    entry.insert("ok".into(), ok.into());
    entry.insert("detail".into(), json!(detail.into()));
    if let Some(fix) = fix.filter(|fix| !fix.is_empty()) {
        entry.insert("fix".into(), json!(fix));
    }
    Value::Object(entry)
}

const UNKNOWN: Value = Value::Null;

fn mode(path: &Path) -> Option<u32> {
    std::fs::metadata(path).ok().map(|meta| meta.mode() & 0o777)
}

/// Whether this user may read, write and enter the folder.
fn open_to_me(path: &Path) -> bool {
    let Ok(path) = std::ffi::CString::new(path.as_os_str().as_encoded_bytes()) else { return false };
    // SAFETY: the path is a NUL-ended string that lives through the call.
    unsafe { libc::access(path.as_ptr(), libc::R_OK | libc::W_OK | libc::X_OK) == 0 }
}

const PRIVATE: [&str; 10] = [
    "config.json",
    "data/vault.json",
    "data/vault.key",
    "data/host.key",
    "data/keystore.json",
    "data/link/link.json",
    "data/workspace.db",
    "data/workspace.json",
    "data/agent-identity.json",
    "logs/botkins.log",
];

/// The data folder: there, this user's own, and closed to everyone else.
fn data_folder(root: &Path, checks: &mut Vec<Value>) -> Result<()> {
    let shown = root.display().to_string();
    if !root.exists() {
        checks.push(check("Data folder", UNKNOWN, format!("{shown} doesn't exist yet. `botkins serve` makes it."), None));
        return Ok(());
    }
    let stat = std::fs::metadata(root)?;
    let me = uid();
    let own = stat.uid() == me || me == 0;
    let closed = stat.mode() & 0o077 == 0;
    let writable = open_to_me(root);
    let detail = if !own {
        " belongs to another user.".to_owned()
    } else if !writable {
        " can't be written by this user.".to_owned()
    } else if !closed {
        format!(" can be read by other users (mode {:o}).", stat.mode() & 0o777)
    } else {
        " is this user's own, and closed to everyone else.".to_owned()
    };
    let fix = if !own {
        Some("Run the command as the user the service runs as, for example with `sudo -u botkins`.".to_owned())
    } else {
        (!closed).then(|| format!("chmod 700 '{shown}'"))
    };
    checks.push(check("Data folder", own && closed && writable, format!("{shown}{detail}"), fix));
    let open: Vec<String> =
        PRIVATE.iter().filter_map(|file| mode(&root.join(file)).filter(|mode| mode & 0o077 != 0).map(|mode| format!("{file} ({mode:o})"))).collect();
    let detail = if open.is_empty() {
        "Keys, the vault, the link's identity, the workspace, the agent identity and the log are readable by this user only.".to_owned()
    } else {
        format!("Readable by other users: {}.", open.join(", "))
    };
    checks.push(check("Private files", open.is_empty(), detail, (!open.is_empty()).then(|| format!("chmod -R go-rwx '{shown}'"))));
    Ok(())
}

/// The config, when it reads well.
fn read_config(context: &mut Context, checks: &mut Vec<Value>) -> Option<Value> {
    let file = context.paths.config.clone();
    match config::load(&file) {
        Ok((value, notes)) => {
            for note in notes {
                context.err(&note);
            }
            let said = if file.exists() { format!("{} is valid.", file.display()) } else { "No config file: every setting is at its default.".to_owned() };
            checks.push(check("Config", true, said, None));
            Some(value)
        }
        Err(error) => {
            checks.push(check("Config", false, error.message, Some("Fix it with `botkins config edit`.".to_owned())));
            None
        }
    }
}

/// `value.key`, which throws as JavaScript does when `value` isn't there.
fn under<'a>(value: &'a Value, name: &str, key: &str) -> Result<&'a Value> {
    match get(value, name) {
        None => Err(CliError::new(format!("Cannot read properties of undefined (reading '{key}')"))),
        Some(Value::Null) => Err(CliError::new(format!("Cannot read properties of null (reading '{key}')"))),
        Some(found) => Ok(found),
    }
}

fn health_checks(seen: &Value, checks: &mut Vec<Value>) {
    let health = get(seen, "health");
    if let Some(beat) = field(health, "eventLoop").filter(|beat| yes(Some(beat))) {
        let mut said = if yes(get(beat, "stalls")) {
            let mut said = format!("{} stall(s) of 1 s or more since start", show(get(beat, "stalls")));
            if let Some(window) = get(beat, "window").filter(|window| yes(Some(window))) {
                said += &format!(", {} in the last {} min", show(get(window, "stalls")), show(get(window, "minutes")));
            }
            said
        } else {
            "No stalls of 1 s or more since start".to_owned()
        };
        said += &if yes(get(beat, "sleeps")) { format!("; {} sleep(s) of the computer not counted.", show(get(beat, "sleeps"))) } else { ".".to_owned() };
        let slow = get(beat, "ok") == Some(&Value::Bool(false));
        let fix = slow.then(|| "See `botkins doctor --json` for the minute-by-minute delays.".to_owned());
        checks.push(check("Event loop", if slow { UNKNOWN } else { json!(true) }, said, fix));
    }
    if let Some(work) = field(health, "agentWork").and_then(Value::as_object).filter(|work| work.contains_key("running")) {
        let work = Value::Object(work.clone());
        let pressured = yes(get(&work, "pressured"));
        let limit = if yes(get(&work, "limit")) {
            format!("Up to {} (your limit)", show(get(&work, "limit")))
        } else if pressured {
            "No configured limit".to_owned()
        } else {
            "Unlimited".to_owned()
        };
        let held = if yes(get(&work, "signal")) && pressured {
            let why = match string(get(&work, "signal")) {
                Some("memory") => "memory is low".to_owned(),
                Some("main thread") => "Botkins is busy".to_owned(),
                Some("cpu") => "the processor is busy".to_owned(),
                _ => show(get(&work, "signal")),
            };
            format!("; new replies held back because {why}.")
        } else {
            ".".to_owned()
        };
        let said = format!("{} running, {} waiting. {limit}{held}", show(get(&work, "running")), show(get(&work, "waiting")));
        let fix = (pressured && string(get(&work, "signal")) == Some("memory"))
            .then(|| "Close other programs, or set a limit for Replies at once (`botkins preferences set repliesMax`).".to_owned());
        checks.push(check("Replies at once", if pressured { UNKNOWN } else { json!(true) }, said, fix));
    }
    if let Some(full) = field(health, "disk").filter(|full| yes(Some(full))) {
        let problems = items(Some(full));
        let said = if problems.is_empty() {
            "Botkins has written its files with no full disk or quota.".to_owned()
        } else {
            let messages: Vec<Value> = problems.iter().map(|problem| get(problem, "message").cloned().unwrap_or(Value::Null)).collect();
            join(&messages, " ")
        };
        let fix = (!problems.is_empty())
            .then(|| "Free space on that disk, or raise this user's quota there. Stale clones and worktrees under /tmp are a common cause.".to_owned());
        checks.push(check("Disk space", problems.is_empty(), said, fix));
    }
}

fn provider_checks(seen: &Value, checks: &mut Vec<Value>) -> Result<()> {
    let Some(providers) = get(seen, "providers").and_then(Value::as_array) else {
        return Err(CliError::new("seen.providers is not iterable"));
    };
    for provider in providers.iter().filter(|provider| yes(get(provider, "enabled"))) {
        let failed = yes(get(provider, "error"));
        let connected = yes(get(provider, "connected"));
        let installed = yes(get(provider, "installed"));
        let message = get(provider, "message").filter(|message| !message.is_null());
        let said = if failed {
            show(get(provider, "error"))
        } else if !installed {
            message.map_or_else(|| "Its command-line tool isn't installed.".to_owned(), js::string)
        } else if connected {
            let account = if yes(get(provider, "account")) { format!(" as {}", show(get(provider, "account"))) } else { String::new() };
            let plan = if yes(get(provider, "plan")) { format!(" ({})", show(get(provider, "plan"))) } else { String::new() };
            format!("Signed in{account}{plan}.")
        } else {
            message.map_or_else(|| "Signed out.".to_owned(), js::string)
        };
        let ok = if failed {
            json!(false)
        } else if connected {
            json!(true)
        } else {
            UNKNOWN
        };
        let fix = (!connected && !failed && installed).then(|| format!("`botkins providers login {}`", show(get(provider, "id"))));
        checks.push(check(&format!("Provider: {}", show(get(provider, "name"))), ok, said, fix));
    }
    if providers.iter().any(|provider| yes(get(provider, "enabled")) && yes(get(provider, "connected"))) {
        return Ok(());
    }
    let paired: Vec<&Value> = items(get(seen, "hosts")).iter().filter(|host| string(get(host, "state")) != Some("revoked")).collect();
    if paired.is_empty() {
        checks.push(check(
            "Model providers",
            false,
            "No provider is signed in, so no bot can answer.",
            Some("Sign one in with `botkins providers login <provider>`.".to_owned()),
        ));
    } else {
        let online = paired.iter().filter(|host| string(get(host, "state")) == Some("online")).count();
        let online = if online > 0 { format!(", {online} online") } else { String::new() };
        let plural = if paired.len() == 1 { "" } else { "s" };
        checks.push(check(
            "Model providers",
            UNKNOWN,
            format!("No local provider is signed in ({} paired computer{plural}{online} can still answer remotely).", paired.len()),
            Some("Sign one in with `botkins providers login <provider>` if you also want local bots.".to_owned()),
        ));
    }
    Ok(())
}

/// What the running service says of itself.
fn running_checks(context: &Context, seen: &Value, config: Option<&Value>, checks: &mut Vec<Value>) -> Result<()> {
    let node = get(seen, "node").filter(|node| !node.is_null()).map_or_else(String::new, |node| format!(", Node.js {}", js::string(node)));
    checks.push(check("Service", true, format!("Running, version {}{node}.", show(get(seen, "version"))), None));
    health_checks(seen, checks);

    let socket = &context.paths.socket;
    let socket_mode = mode(socket);
    let shared = socket_mode.is_some_and(|mode| mode & 0o077 != 0);
    let said = match socket_mode {
        None => socket.display().to_string(),
        Some(mode) => format!("{} is mode {mode:o}{}", socket.display(), if shared { ": other users can reach the service." } else { ", this user only." }),
    };
    checks.push(check("Control socket", !shared, said, shared.then(|| format!("chmod 600 '{}'", socket.display()))));

    let locked = yes(get(under(seen, "vault", "locked")?, "locked"));
    let secrets = if locked { None } else { Some(under(seen, "secrets", "source")?) };
    let file = secrets.is_some_and(|secrets| string(get(secrets, "source")) == Some("file"));
    let said = match secrets {
        None => "The credential vault can't be opened with this host key.".to_owned(),
        Some(secrets) => format!(
            "The vault's key and the phone link's are wrapped by the host key from the {}.{}",
            show(get(secrets, "where")),
            if file { " A key file protects a copy of the data folder only when it is kept outside it." } else { "" }
        ),
    };
    let ok = if locked {
        json!(false)
    } else if file {
        UNKNOWN
    } else {
        json!(true)
    };
    let fix = locked.then(|| "Put the earlier host key back, or reset the vault from a paired phone (Settings › Credentials).".to_owned());
    checks.push(check("Secrets at rest", ok, said, fix));

    if let Some(shell) = get(seen, "botShell").filter(|shell| yes(Some(shell))) {
        let good = yes(get(shell, "ok"));
        let said = if good {
            format!("Finds `botkins` at {}, and it reaches this service (process {}).", show(get(shell, "launcher")), show(get(shell, "pid")))
        } else {
            show(get(shell, "problem"))
        };
        let fix = (!good).then(|| "Restart Botkins: it makes the command and BOTKINS_SOCKET for its bots when it starts.".to_owned());
        checks.push(check("A bot's shell", get(shell, "ok").cloned().unwrap_or(Value::Null), said, fix));
    }

    let link = under(seen, "link", "locked")?;
    let (locked, enabled, listening) = (yes(get(link, "locked")), yes(get(link, "enabled")), yes(get(link, "listening")));
    let said = if locked {
        "The link's identity can't be opened with this host key, so phone access is off.".to_owned()
    } else if !enabled {
        "Phone access is off.".to_owned()
    } else if listening {
        format!("Listening on port {}.", show(get(link, "port")))
    } else {
        let port = config.and_then(|config| config::read(config, "link.port"));
        format!("Phone access is on, and the link is not listening on port {}.", show_or(port, ""))
    };
    let ok = if locked {
        json!(false)
    } else if enabled {
        get(link, "listening").cloned().unwrap_or(Value::Null)
    } else {
        UNKNOWN
    };
    let fix = if enabled && !listening {
        Some("Another program may hold the port. See `botkins logs`, or choose another with `botkins config set link.port`.".to_owned())
    } else {
        (!enabled).then(|| "`botkins config set link.enabled true`".to_owned())
    };
    checks.push(check("Phone link", ok, said, fix));
    provider_checks(seen, checks)
}

/// The install folder of the whole computer's service: root's own, all the way up, or no update is installed into it.
fn install_folder(context: &Context, checks: &mut Vec<Value>) {
    let Some(layout) = this_program().ok().and_then(|program| install_layout(&program)) else { return };
    let installed = manager(context, Vec::new(), &Said::default(), None).installed();
    if installed.is_none_or(|found| found.scope != Scope::System) {
        return;
    }
    let root = layout.install_root.display().to_string();
    match not_root_owned(&layout.install_root, Path::new("/")) {
        None => checks.push(check("Install folder", true, format!("{root} and every folder above it are root's own, so updates can be installed."), None)),
        Some(problem) => {
            let words = not_root_owned_words(&problem, &root);
            let (said, commands) = words.split_once(" On the computer: ").unwrap_or((&words, ""));
            let fix = commands.strip_prefix('`').and_then(|rest| rest.strip_suffix("`.")).map(str::to_owned);
            checks.push(check("Install folder", false, format!("{said} No update is installed until it is put right."), fix));
        }
    }
}

/// The installed service's files: the ones this version writes, or older ones.
fn service_files(context: &Context, checks: &mut Vec<Value>) -> Result<()> {
    let services = manager(context, Vec::new(), &Said::default(), None);
    let state: Refreshed = match wait(services.refresh(false, true))? {
        Ok(state) => state,
        Err(error) => {
            if error.code() != Some(NOT_INSTALLED) {
                checks.push(check(
                    "Service files",
                    UNKNOWN,
                    error.message(),
                    Some("`botkins service install`, with the options it was first installed with, writes it anew.".to_owned()),
                ));
            }
            return Ok(());
        }
    };
    let sudo = if state.found.scope == Scope::System { "sudo " } else { "" };
    if !state.changed.is_empty() || state.kept.is_empty() {
        let changed = !state.changed.is_empty();
        let said = if changed {
            format!("Not the ones this version of Botkins writes: {}. The service runs under what an earlier version wrote.", state.changed.join(", "))
        } else {
            format!("{} is as this version of Botkins writes it.", state.found.file)
        };
        let fix = changed.then(|| format!("`{sudo}botkins service refresh` writes them and keeps what was chosen at install."));
        checks.push(check("Service files", !changed, said, fix));
    }
    // A file with a setting of the person's own is theirs to keep: no update replaces it, so it may be an earlier version's.
    for entry in &state.kept {
        let more = if entry.lines.len() > 3 { format!("; and {} more", entry.lines.len() - 3) } else { String::new() };
        let said = format!(
            "It holds settings that Botkins did not write ({}{more}), so no update replaces it, and it may be as an earlier version wrote it.",
            entry.lines.iter().take(3).cloned().collect::<Vec<_>>().join("; ")
        );
        let fix = if state.found.kind.name() == "systemd" {
            let user = if state.found.scope == Scope::User { "--user " } else { "" };
            format!(
                "Environment variables and folders for bots are kept by an update. Put anything else in `systemctl {user}edit botkins.service`, which every update keeps, take it out of the file, and run `{sudo}botkins service refresh`."
            )
        } else {
            "Environment variables are kept by an update. For anything else: `botkins service install` writes the file anew.".to_owned()
        };
        checks.push(check(&format!("Service file {}", entry.file), UNKNOWN, said, Some(fix)));
    }
    Ok(())
}

/// `new URL(address).host`.
fn host_of(address: &str) -> String {
    url::Url::parse(address).map_or_else(
        |_| address.to_owned(),
        |url| {
            let host = url.host_str().unwrap_or("");
            url.port().map_or_else(|| host.to_owned(), |port| format!("{host}:{port}"))
        },
    )
}

/// The relay: whether this computer can reach it at all. Nothing of the workspace is sent.
fn relay_check(seen: Option<&Value>, config: &Value, checks: &mut Vec<Value>) -> Result<()> {
    let relay = seen.map(|seen| under(seen, "relay", "url")).transpose()?;
    let url = relay
        .and_then(|relay| get(relay, "url"))
        .filter(|url| !url.is_null())
        .or_else(|| config::read(config, "relay.url"))
        .map_or_else(String::new, js::string);
    let url = url.trim_end_matches('/').to_owned();
    let wanted = match relay {
        Some(relay) => yes(get(relay, "enabled")),
        None => yes(config::read(config, "relay.enabled")),
    };
    let mut request = WebRequest::new("GET", format!("{url}/"), Duration::from_secs(6));
    request.follow = false;
    let host = host_of(&url);
    match wait(async { Net::new().send(request).await })? {
        Ok(response) => {
            let connected = relay.is_some_and(|relay| get(relay, "connected") == Some(&Value::Bool(true)));
            let what = if !wanted {
                "The relay is off: phones reach this host on its own network only."
            } else if relay.is_none() {
                "It is switched on."
            } else if connected {
                "This host is connected to it."
            } else {
                "This host is not connected to it yet."
            };
            let ok = if !wanted {
                UNKNOWN
            } else if relay.is_some() {
                json!(connected)
            } else {
                json!(true)
            };
            let fix = (!wanted).then(|| "`botkins relay on` lets a phone reach this host from another network.".to_owned());
            checks.push(check("Relay", ok, format!("{host} answers (HTTP {}). {what}", response.status), fix));
        }
        Err(why) => {
            let ok = if wanted { json!(false) } else { UNKNOWN };
            let fix = wanted.then(|| "Check this computer's outgoing HTTPS access.".to_owned());
            checks.push(check("Relay", ok, format!("{host} can't be reached from this computer ({why})."), fix));
        }
    }
    Ok(())
}

/// Everything `botkins doctor` looks at.
fn examine(context: &mut Context) -> Result<Value> {
    let mut checks = Vec::new();
    data_folder(&context.paths.root, &mut checks)?;
    let config = read_config(context, &mut checks);
    // The service, through its socket.
    let mut seen = None;
    match context.call("doctor", []) {
        Ok(answer) => seen = Some(answer).filter(|answer| yes(Some(answer))),
        Err(error) if error.is("NOT_RUNNING") => {
            let hint = if launched_by_app(&context_env(context)) { OPEN_THE_APP } else { "Start it with `botkins service start` or `botkins serve`." };
            checks.push(check("Service", UNKNOWN, format!("Not running, so the phone link, the relay and the providers can't be asked. {hint}"), None));
        }
        Err(error) => checks.push(check("Service", false, error.message, None)),
    }
    if let Some(seen) = &seen {
        running_checks(context, seen, config.as_ref(), &mut checks)?;
    } else if let Some(config) = &config {
        let port = config::read(config, "link.port");
        let number = port.and_then(Value::as_u64).and_then(|port| u16::try_from(port).ok()).unwrap_or(0);
        // It finds out by listening there for a moment itself.
        let free = TcpListener::bind(("0.0.0.0", number)).is_ok();
        let said = format!("Port {}{}", show(port), if free { " is free." } else { " is in use by another program." });
        let fix = (!free).then(|| "Choose another with `botkins config set link.port`.".to_owned());
        checks.push(check("Phone link port", if free { json!(true) } else { UNKNOWN }, said, fix));
    }
    install_folder(context, &mut checks);
    service_files(context, &mut checks)?;
    if let Some(config) = &config {
        relay_check(seen.as_ref(), config, &mut checks)?;
    }
    let mut report = Map::new();
    report.insert("ok".into(), json!(checks.iter().all(|entry| get(entry, "ok") != Some(&Value::Bool(false)))));
    report.insert("user".into(), json!(user_name()));
    report.insert("dataDir".into(), json!(context.paths.root));
    report.insert("checks".into(), Value::Array(checks));
    if let Some(seen) = &seen {
        if let Some(only) = get(seen, "desktopOnly") {
            report.insert("desktopOnly".into(), only.clone());
        }
        if let Some(health) = get(seen, "health").filter(|health| yes(Some(health))) {
            report.insert("health".into(), health.clone());
        }
    }
    Ok(Value::Object(report))
}

pub(super) fn doctor(context: &mut Context) -> Result<i32> {
    let report = examine(context)?;
    let color = context.color;
    context.print_with(&report, |report| {
        let checks = items(get(report, "checks"));
        let mut lines: Vec<String> = checks
            .iter()
            .map(|entry| {
                let mark = match get(entry, "ok") {
                    Some(Value::Bool(true)) => color.green("ok  "),
                    Some(Value::Bool(false)) => color.red("FAIL"),
                    _ => color.yellow("note"),
                };
                let fix = if yes(get(entry, "fix")) { format!("\n      {}", color.dim(&format!("→ {}", show(get(entry, "fix"))))) } else { String::new() };
                format!("{mark}  {}: {}{fix}", color.bold(&show(get(entry, "name"))), show(get(entry, "detail")))
            })
            .collect();
        let failed = checks.iter().filter(|entry| get(entry, "ok") == Some(&Value::Bool(false))).count();
        lines.push(String::new());
        lines.push(if failed > 0 {
            color.red(&format!("{failed}{} fixing.", if failed == 1 { " thing needs" } else { " things need" }))
        } else {
            color.green("Nothing needs fixing.")
        });
        let only = items(get(report, "desktopOnly"));
        if !only.is_empty() {
            lines.push(String::new());
            lines.push("Not available on a terminal host (use the desktop app for these):".to_owned());
            lines.extend(only.iter().map(|item| format!("  - {}", show(Some(item)))));
        }
        lines.join("\n")
    });
    Ok(if yes(get(&report, "ok")) { Exit::OK } else { Exit::FAILED })
}
