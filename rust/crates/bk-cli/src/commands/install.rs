//! The commands of `desktop/cli/commands/install.mjs`.

use std::{
    os::{fd::AsFd, unix::fs::MetadataExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::Arc,
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::{
        service::context_env,
        system::{Said, manager, own_command, refused, this_program, uid, wait},
    },
    context::Context,
    input::confirm,
    jsv::{get, items, show, show_or, string, yes},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Value, js, json};
use bk_service::{
    desktop::{Service, prepare_desktop_update, read_text, wants_managed_desktop},
    install::{install_layout, not_root_owned},
    manager::{InstallOptions, Prepare, Scope, ServiceManager},
    reach::in_bot_shell,
    tools,
};

/// The commands of `cli/commands/install.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("service", Node::group("Install Botkins as a service that starts with the computer, and start or stop it", vec![
                ("install", Node::leaf("Install the service and start it", "botkins service install [--system | --user] [--run-as <user>] [--allow-path <dir>]… [--encrypted-key] [--screen | --no-screen] [--no-start]", install)
                    .options(vec![Opt::flag("system", "For the whole computer (needs root). The default as root"), Opt::flag("user", "For you alone, kept running while you are signed out. The default otherwise"), Opt::text("run-as", "user", "The user the whole computer's service runs as (Linux: botkins, made when missing)"), Opt::many("allow-path", "dir", "Linux, whole computer: one more folder bots may write to, such as a project folder"), Opt::flag("encrypted-key", "Linux, whole computer: encrypt the host key to this machine with systemd-creds (its TPM when it has one)"), Opt::flag("screen", "Linux: prefer a private Botkins desktop even when a personal display is supplied"), Opt::flag("no-screen", "Disable private desktop startup on this Linux service"), Opt::flag("no-start", "Write the service's files without starting it")])
                    .details("Installing again is safe: the service's files are written anew, and the data folder, the paired phones and the host key are left as they are.")),
                ("uninstall", Node::leaf("Stop the service and remove its files (the data stays)", "botkins service uninstall [--yes]", uninstall)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
                ("refresh", Node::leaf("Bring the service's files up to date with this version of Botkins", "botkins service refresh [--check] [--no-restart]", refresh)
                    .options(vec![Opt::flag("check", "Only say whether the files are up to date, and change nothing"), Opt::flag("no-restart", "Write the files without restarting the service")])
                    .details("A release can change what the service's file says. An update writes the new version's files by itself, so this is for the times it couldn't: `botkins doctor` says when. Everything chosen when the service was installed is kept (the user it runs as, the data folder, the folders named with --allow-path, where the host key comes from), and so is every environment variable you added: they are read from the installed file. A file with any other change of yours is left as it is. A file that is replaced is kept once more beside it, as <name>.bak. On macOS a changed job is loaded again, which starts it.")),
                ("start", Node::leaf("Start the service", "botkins service start", start)),
                ("stop", Node::leaf("Stop the service", "botkins service stop [--yes]", stop)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
                ("restart", Node::leaf("Restart the service", "botkins service restart [--yes]", restart)
                    .options(vec![Opt::flag("yes", "Don't ask first").short('y')])),
                ("status", Node::leaf("Show what the computer's service manager says about the service", "botkins service status", status)),
            ])
                .details("On Linux this is a systemd unit; on macOS a launchd job. As root the service is the whole computer's and runs as its own user; otherwise it is yours alone.")),
    ]
}

/// This computer's service manager, with this copy of `botkins` as what the service starts.
fn services(context: &Context, said: &Said, prepare: Option<Prepare>) -> Result<ServiceManager> {
    Ok(manager(context, own_command(&this_program()?), said, prepare))
}

/// Waits for what the manager does, showing what it said, and turns a refusal into the command's end.
fn done<T>(context: &mut Context, said: &Said, outcome: Result<bk_base::Result<T>>) -> Result<T> {
    said.show(context);
    outcome?.map_err(refused)
}

/// The private desktop's packages, installed by the release's own helper before the service is.
fn desktop_tools(context: &Context, said: &Said) -> Prepare {
    let env = context_env(context);
    let said = said.clone();
    let release = this_program().ok().and_then(|program| program.parent()?.parent().map(Path::to_path_buf));
    Arc::new(move |mode: String, scope: Scope| {
        let (env, said, release) = (env.clone(), said.clone(), release.clone());
        Box::pin(async move {
            install_desktop_tools(&env, &said, release, &mode, scope);
            Ok(())
        })
    })
}

fn install_desktop_tools(env: &std::collections::BTreeMap<String, String>, said: &Said, release: Option<PathBuf>, mode: &str, scope: Scope) {
    if env.get("BOTKINS_INSTALLER").is_some_and(|value| value == "1") {
        return;
    }
    // System services do not inherit the graphical login from the terminal running the installer.
    let mut asked = match scope {
        Scope::User => env.clone(),
        Scope::System => env.get_key_value("BOTKINS_DESKTOP").map(|(key, value)| (key.clone(), value.clone())).into_iter().collect(),
    };
    if !mode.is_empty() {
        asked.insert("BOTKINS_DESKTOP".to_owned(), mode.to_owned());
    }
    if !wants_managed_desktop(&asked, false, &read_text) {
        return;
    }
    let helper = release.map(|release| release.join("docker").join("desktop").join("install-tools"));
    let trusted = helper.filter(|helper| {
        let Ok(file) = std::fs::symlink_metadata(helper) else { return false };
        file.is_file()
            && (uid() != 0
                || (file.uid() == 0 && file.mode() & 0o022 == 0 && helper.parent().is_some_and(|folder| not_root_owned(folder, Path::new("/")).is_none())))
    });
    let Some(helper) = trusted else {
        said.add("Install the private desktop packages with the signed Linux installer or your system package manager.");
        return;
    };
    let mut run = Command::new("/bin/sh");
    run.arg(helper).envs(env).envs(&asked).stdin(Stdio::null());
    // What the helper prints goes with the notes, not with what a program reads.
    if let Ok(errors) = std::io::stderr().as_fd().try_clone_to_owned() {
        run.stdout(Stdio::from(errors));
    }
    if !run.status().is_ok_and(|status| status.success()) {
        said.add("Botkins can start without a desktop until the display packages are available.");
    }
}

fn install(context: &mut Context) -> Result<i32> {
    if context.flag("system") && context.flag("user") {
        return Err(CliError::exit("Choose --system or --user.", Exit::USAGE, None));
    }
    if context.flag("screen") && context.flag("no-screen") {
        return Err(CliError::exit("Choose --screen or --no-screen.", Exit::USAGE, None));
    }
    let start = !context.flag("no-start");
    let options = InstallOptions {
        scope: if context.flag("system") { Some(Scope::System) } else { context.flag("user").then_some(Scope::User) },
        // A data folder named on purpose (--data-dir, or BOTKINS_DATA_DIR) is the one the service is installed on.
        data_dir: (context.paths.scope == crate::paths::Scope::Custom).then(|| context.paths.root.display().to_string()),
        run_as: context.opt("run-as").map(str::to_owned),
        allow_paths: context.options.many("allow-path").into_iter().map(str::to_owned).collect(),
        encrypted_key: context.flag("encrypted-key"),
        screen: if context.flag("no-screen") { Some(false) } else { context.flag("screen").then_some(true) },
        start,
    };
    let said = Said::default();
    let prepare = desktop_tools(context, &said);
    let manager = services(context, &said, Some(prepare))?;
    let outcome = wait(manager.install(options));
    let result = done(context, &said, outcome)?.to_value();
    let installer = context.env.get("BOTKINS_INSTALLER") == Some("1");
    context.print_with(&result, |result| {
        let place =
            if string(get(result, "scope")) == Some("system") { " for the whole computer".to_owned() } else { format!(" for {}", show(get(result, "user"))) };
        let row = |name: &str, key: &str| vec![name.to_owned(), show_or(get(result, key), "")];
        let rows = [row("Service file", "file"), row("Runs as", "user"), row("Data folder", "dataDir"), row("Host key", "key")];
        let mut lines = vec![
            format!("Botkins is installed as a service{place}{}", if start { " and started." } else { "." }),
            String::new(),
            table(&["", ""], &rows).split('\n').skip(1).collect::<Vec<_>>().join("\n"),
        ];
        if yes(get(result, "note")) {
            lines.extend([String::new(), show(get(result, "note"))]);
        }
        // The installer says what comes next in its own words.
        if !installer {
            lines.extend([String::new(), "Next: `botkins status`, then `botkins providers login <provider>` and `botkins pair`.".to_owned()]);
        }
        lines.join("\n")
    });
    Ok(Exit::OK)
}

fn uninstall(context: &mut Context) -> Result<i32> {
    if !context.args.is_empty() {
        return Err(usage("`botkins service uninstall` takes no arguments."));
    }
    if in_bot_shell(&context_env(context)) {
        return Err(CliError::exit("A bot cannot uninstall the Botkins service it is running in.", Exit::FAILED, Some("BOT_SHELL_FORBIDDEN")));
    }
    if !confirm(context, "Stop Botkins and remove it from this computer's services? Its data folder stays.")? {
        return Ok(Exit::FAILED);
    }
    let said = Said::default();
    let manager = services(context, &said, None)?;
    let outcome = wait(manager.uninstall());
    let removed = done(context, &said, outcome)?;
    let value = json!({"kind": removed.kind.name(), "scope": removed.scope.name(), "file": removed.file});
    let said = format!("The service is removed. The data folder ({}) and the host key are still there.", context.paths.root.display());
    context.print(&value, said);
    Ok(Exit::OK)
}

/// The files a refresh left alone, and why.
fn kept_words(result: &Value) -> String {
    let kept = items(get(result, "kept"));
    if kept.is_empty() {
        return String::new();
    }
    let lines: Vec<String> = kept
        .iter()
        .map(|entry| {
            let settings = items(get(entry, "lines"));
            let first: Vec<Value> = settings.iter().take(3).cloned().collect();
            let more = if settings.len() > 3 { format!("; and {} more", settings.len() - 3) } else { String::new() };
            format!("  {}: {}{more}", show(get(entry, "file")), crate::jsv::join(&first, "; "))
        })
        .collect();
    format!(
        "\nLeft as {}, because of settings that `botkins service install` did not write:\n{}",
        if kept.len() == 1 { "it is" } else { "they are" },
        lines.join("\n")
    )
}

fn refresh(context: &mut Context) -> Result<i32> {
    let check = context.flag("check");
    let restart = !context.flag("no-restart");
    let said = Said::default();
    let manager = services(context, &said, None)?;
    let outcome = wait(manager.refresh(!check, restart));
    let found = done(context, &said, outcome)?;
    if !check && found.found.kind.name() == "systemd" {
        let service = Service { kind: found.found.kind, scope: found.found.scope };
        let layout = install_layout(&this_program()?);
        wait(prepare_desktop_update(&service, layout.as_ref(), &tools::System, uid()))?.map_err(refused)?;
    }
    let result = found.to_value();
    let version = &context.version;
    let changed = items(get(&result, "changed"));
    let list = changed.iter().map(|path| format!("  {}", js::string(path))).collect::<Vec<_>>().join("\n");
    let words = if changed.is_empty() {
        if found.kept.is_empty() {
            format!("The service's files are up to date with Botkins {version}.")
        } else {
            format!("No other file of the service needs writing for Botkins {version}.")
        }
    } else if check {
        let sudo = if found.found.scope == Scope::System { "sudo " } else { "" };
        format!("Not up to date with Botkins {version}:\n{list}\nWrite them with `{sudo}botkins service refresh`.")
    } else {
        let next = if !restart && found.found.kind.name() == "systemd" { "\nRestart the service to run it with them: `botkins service restart`." } else { "" };
        format!("Written for Botkins {version} (what was there is beside each, as <name>.bak):\n{list}{next}")
    };
    let words = words + &kept_words(&result);
    let stale = check && !changed.is_empty();
    context.print(&result, words);
    Ok(if stale { Exit::FAILED } else { Exit::OK })
}

#[derive(Clone, Copy)]
enum Act {
    Start,
    Stop,
    Restart,
}

fn act(context: &mut Context, act: Act) -> Result<i32> {
    let (verb, destructive, words) = match act {
        Act::Start => ("start", false, "Botkins is starting. `botkins status` shows it."),
        Act::Stop => ("stop", true, "Botkins is stopped."),
        Act::Restart => ("restart", true, "Botkins is restarting. `botkins status` shows it."),
    };
    if !context.args.is_empty() {
        let instead =
            if destructive { ". To stop a chat turn, run `botkins chats stop <chat>`. To stop a worker, run `botkins workers stop <id>`." } else { "." };
        return Err(usage(format!("`botkins service {verb}` takes no arguments{instead}")));
    }
    if destructive && in_bot_shell(&context_env(context)) {
        return Err(CliError::exit(
            format!(
                "A bot cannot {verb} the Botkins service it is running in. To stop a chat turn, run `botkins chats stop <chat>`; to stop a worker, run `botkins workers stop <id>`."
            ),
            Exit::FAILED,
            Some("BOT_SHELL_FORBIDDEN"),
        ));
    }
    let question = if matches!(act, Act::Restart) { "Restart the Botkins service?" } else { "Stop the Botkins service?" };
    if destructive && !confirm(context, question)? {
        return Ok(Exit::FAILED);
    }
    let said = Said::default();
    let manager = services(context, &said, None)?;
    let outcome = wait(async {
        match act {
            Act::Start => manager.start().await,
            Act::Stop => manager.stop().await,
            Act::Restart => manager.restart().await,
        }
    });
    done(context, &said, outcome)?;
    context.print(&json!({"ok": true}), words);
    Ok(Exit::OK)
}

fn start(context: &mut Context) -> Result<i32> {
    act(context, Act::Start)
}

fn stop(context: &mut Context) -> Result<i32> {
    act(context, Act::Stop)
}

fn restart(context: &mut Context) -> Result<i32> {
    act(context, Act::Restart)
}

fn status(context: &mut Context) -> Result<i32> {
    let said = Said::default();
    let manager = services(context, &said, None)?;
    let outcome = wait(manager.status());
    let status = done(context, &said, outcome)?.to_value();
    let words = if !yes(get(&status, "installed")) {
        "Botkins isn't installed as a service here. Install it with `botkins service install`.".to_owned()
    } else {
        let place = if string(get(&status, "scope")) == Some("system") { "the whole computer" } else { "this user" };
        let running = if yes(get(&status, "active")) {
            if yes(get(&status, "pid")) { format!("Running (pid {})", show(get(&status, "pid"))) } else { "Running".to_owned() }
        } else {
            "Not running".to_owned()
        };
        let starts = if yes(get(&status, "enabled")) { ", starts with the computer" } else { ", doesn't start by itself" };
        let again = if yes(get(&status, "restarts")) { format!(", restarted {} times", show(get(&status, "restarts"))) } else { String::new() };
        format!(
            "Installed ({}, {place}): {}\n{running} — {}{starts}{again}.",
            show(get(&status, "kind")),
            show(get(&status, "file")),
            show(get(&status, "state"))
        )
    };
    let up = yes(get(&status, "installed")) && yes(get(&status, "active"));
    context.print(&status, words);
    Ok(if up { Exit::OK } else { Exit::NOT_RUNNING })
}
