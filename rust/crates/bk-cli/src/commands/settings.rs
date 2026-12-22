//! The commands of `desktop/cli/commands/settings.mjs`.

use std::{
    future::Future,
    path::{Path, PathBuf},
    pin::Pin,
    time::Duration,
};

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::system::{Said, manager, own_command, this_program, uid, wait},
    config::{self, Refused, SETTINGS},
    context::Context,
    input::{ask, edit},
    jsv::{get, items, join, show, string},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Value, js, json};
use bk_care::{release::latest_release, web::Net};
use bk_service::{
    install::{
        self, Apply, Latest, Layout, Managed, REQUEST, Refresh, Release, Shape, apply_update, asset_name, current_arch, current_platform, install_layout,
        is_newer, not_root_owned, not_root_owned_words, take_request, unmanaged, write_last_update,
    },
    manager::Scope,
    release::{Gpgv, Http, RELEASES},
    rights::Host,
};

/// The commands of `cli/commands/settings.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("config", Node::group("Read and change this host's settings", vec![
                ("get", Node::leaf("Show every setting, or one", "botkins config get [<setting>]", config_get)),
                ("set", Node::leaf("Change one setting", "botkins config set <setting> <value>", config_set)
                    .details("Examples: `botkins config set name \"Studio server\"`, `botkins config set link.port 47611`, `botkins config set link.addresses server.example.com`.")),
                ("edit", Node::leaf("Open the settings in your editor", "botkins config edit", config_edit)
                    .details("Uses $VISUAL, then $EDITOR, then vi. What you save is checked before it is used: a mistake is shown with its line, and nothing changes until the file is right.")),
                ("path", Node::leaf("Print where the config file is", "botkins config path", config_path)),
            ])
                .details("Settings are in config.json in the data folder, checked whole before they are saved. Bots, chats and routines are not here: see `botkins bots` and `botkins routines`.")),
        ("update", Node::leaf("Install the latest signed release", "botkins update [--check | --apply]", update)
                .options(vec![Opt::flag("check", "Only say whether there is a newer release"), Opt::flag("apply", "Install now, in this process (what the service's own update job runs)")])
                .details("An update is taken only from the project's own releases, and only when its checksums carry the Botkins release key's signature (GnuPG checks it). The new version is unpacked beside the old one and the service restarts on it; if it doesn't stay up, the old one is put back. For the whole computer's service, run it as root (with sudo).")),
    ]
}

/// The config through the running service, or straight from the file when no service holds it. (While the service runs it
/// is the only one that touches the data folder's files.)
struct Store {
    live: bool,
}

fn store(context: &Context) -> Store {
    Store { live: context.client.running() }
}

fn refused(refused: Refused) -> CliError {
    let mut error = CliError::new(refused.message);
    if !refused.problems.is_empty() {
        error.problems = Some(refused.problems);
    }
    error
}

impl Store {
    fn get(&self, context: &mut Context) -> Result<Value> {
        if self.live {
            return context.call("config.get", []);
        }
        match config::load(&context.paths.config) {
            Ok((value, notes)) => {
                for note in notes {
                    context.err(&note);
                }
                Ok(value)
            }
            Err(why) => Err(refused(why)),
        }
    }

    fn replace(&self, context: &mut Context, next: &Value) -> Result<Value> {
        if self.live {
            return context.call("config.replace", [next.clone()]);
        }
        let before = match config::load(&context.paths.config) {
            Ok((value, notes)) => {
                for note in notes {
                    context.err(&note);
                }
                value
            }
            Err(why) => return Err(refused(why)),
        };
        let saved = config::save(&context.paths.config, next).map_err(refused)?;
        Ok(json!({"changed": config::changed(&before, &saved), "restart": []}))
    }
}

fn said(result: &Value, live: bool) -> String {
    let changed = items(get(result, "changed"));
    if changed.is_empty() {
        return "Nothing changed.".to_owned();
    }
    let restart = items(get(result, "restart"));
    let tail = if !restart.is_empty() {
        format!(
            "\n{}{} effect when the service restarts (`botkins service restart`).",
            join(restart, ", "),
            if restart.len() == 1 { " takes" } else { " take" }
        )
    } else if live {
        String::new()
    } else {
        "\nThe service is not running: it reads this when it starts.".to_owned()
    };
    format!("Saved: {}.{tail}", join(changed, ", "))
}

fn config_get(context: &mut Context) -> Result<i32> {
    let live = store(context);
    let current = live.get(context)?;
    if let Some(key) = context.args.first().cloned() {
        if config::setting(&key).is_none() {
            return Err(CliError::coded(format!("{key} is not a setting. Run `botkins config get` to see them all."), "NOT_FOUND"));
        }
        let value = config::read(&current, &key).cloned();
        let text = match &value {
            Some(Value::String(text)) => Some(text.clone()),
            Some(other) => Some(js::stringify(other)),
            None => None,
        };
        context.print(value.as_ref().unwrap_or(&Value::Null), text);
        return Ok(0);
    }
    let rows: Vec<Vec<String>> = SETTINGS
        .iter()
        .map(|setting| {
            let shown = config::read(&current, setting.name).map(js::stringify).unwrap_or_default();
            vec![setting.name.to_owned(), shown, format!("{}{}", setting.about, if setting.restart { " (restart)" } else { "" })]
        })
        .collect();
    context.print_with(&current, |_| table(&["SETTING", "VALUE", "WHAT IT IS"], &rows));
    Ok(0)
}

fn config_set(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the setting and its new value."));
    }
    let (key, raw) = (context.args[0].clone(), context.args[1].clone());
    let live = store(context);
    let next = (|| -> Result<Value> {
        let current = live.get(context).map_err(|error| CliError::coded(error.message, "INVALID_CONFIG"))?;
        let value = config::parse_value(&key, &raw).map_err(|message| CliError::coded(message, "INVALID_CONFIG"))?;
        config::with_setting(&current, &key, value).map_err(|message| CliError::coded(message, "INVALID_CONFIG"))
    })()?;
    let result = live.replace(context, &next)?;
    let mut shown = result.as_object().cloned().unwrap_or_default();
    shown.insert("value".into(), config::read(&next, &key).cloned().unwrap_or(Value::Null));
    context.print(&Value::Object(shown), said(&result, live.live));
    Ok(0)
}

fn config_edit(context: &mut Context) -> Result<i32> {
    if !context.stdin.is_tty() || context.json {
        return Err(usage("`botkins config edit` needs a terminal. Use `botkins config set` in a script."));
    }
    let live = store(context);
    let mut text = js::stringify_indented(&live.get(context)?, 2) + "\n";
    loop {
        text = edit(context, &text, "config.json")?;
        let (parsed, problems) = match serde_json::from_str::<Value>(&text) {
            Ok(parsed) => {
                let (_, problems) = config::validate(&parsed);
                (Some(parsed), problems)
            }
            Err(error) => (None, vec![format!("The file is not JSON: {}", crate::client::json_message(&text, &error))]),
        };
        if let (Some(parsed), true) = (&parsed, problems.is_empty()) {
            let result = live.replace(context, parsed)?;
            context.print(&result, said(&result, live.live));
            return Ok(0);
        }
        context.err(&format!("The settings were not saved:\n  {}", problems.join("\n  ")));
        let answer = ask(context, "Edit again? [Y/n] ", false)?;
        let answer = js::trim(&answer).to_lowercase();
        if !(answer.is_empty() || answer == "y" || answer == "yes") {
            return Ok(Exit::FAILED);
        }
    }
}

fn config_path(context: &mut Context) -> Result<i32> {
    let path = context.paths.config.to_string_lossy().into_owned();
    let value = json!({"path": path, "exists": context.paths.config.exists()});
    context.print(&value, path.clone());
    Ok(0)
}

/// The latest release, asked from here.
struct FromGithub;

impl Latest for FromGithub {
    fn latest(&self) -> Pin<Box<dyn Future<Output = bk_base::Result<Release>> + Send + '_>> {
        Box::pin(async {
            let found = latest_release(&Net::new(), None, false).await.map_err(|cause| bk_base::Error::new(cause.message()))?;
            Ok(Release { version: found.version, assets: found.assets })
        })
    }
}

/// The new version writes the service's files as it would install them: its own `service refresh`.
struct ByTheNewVersion {
    env: Vec<(String, String)>,
}

impl Refresh for ByTheNewVersion {
    fn refresh<'a>(&'a self, folder: &'a Path) -> Pin<Box<dyn Future<Output = bk_base::Result<Option<Vec<String>>>> + Send + 'a>> {
        Box::pin(async move {
            let program = folder.join("bin").join("botkins");
            let words = ["service", "refresh", "--no-restart", "--json"];
            let failed = |why: String| bk_base::Error::new(format!("Command failed: {} {}\n{why}", program.display(), words.join(" ")));
            let mut command = tokio::process::Command::new(&program);
            command.args(words).env_clear().envs(self.env.iter().cloned()).stdin(std::process::Stdio::null()).kill_on_drop(true);
            let done = tokio::time::timeout(Duration::from_secs(120), command.output())
                .await
                .map_err(|_| failed("it took longer than 120 s".to_owned()))?
                .map_err(|error| failed(error.to_string()))?;
            if !done.status.success() {
                return Err(failed(String::from_utf8_lossy(&done.stderr).into_owned()));
            }
            // The files it wrote, so that undoing the update takes away the ones it added and no others.
            let said: Option<Value> = serde_json::from_slice(&done.stdout).ok();
            let changed = said.as_ref().and_then(|said| said.get("changed")).and_then(Value::as_array);
            Ok(changed.map(|list| list.iter().filter_map(Value::as_str).map(str::to_owned).collect()))
        })
    }
}

/// Whether the whole computer's service is the one installed.
fn system_service(context: &Context, program: &Path) -> bool {
    manager(context, own_command(program), &Said::default(), None).installed().is_some_and(|found| found.scope == Scope::System)
}

/// What a check finds with no service to ask: the same question, asked from here.
fn check_here(context: &Context, program: &Path, layout: Option<&Layout>) -> Result<Value> {
    let found = wait(async { latest_release(&Net::new(), None, false).await })?.map_err(|cause| CliError::new(cause.message()))?;
    let newer = is_newer(&found.version, &context.version)?;
    // The whole computer's install is updated by root, only into a folder that is root's alone: said here too.
    let unsafe_folder = layout.filter(|_| newer && system_service(context, program)).and_then(|layout| {
        not_root_owned(&layout.install_root, Path::new("/")).map(|found| not_root_owned_words(&found, &layout.install_root.display().to_string()))
    });
    let can_install =
        newer && layout.is_some() && unsafe_folder.is_none() && found.assets.contains(&asset_name(&found.version, current_platform(), current_arch())?);
    let mut state = bk_base::Map::new();
    state.insert("status".into(), json!(if newer { "available" } else { "current" }));
    state.insert("current".into(), json!(context.version));
    state.insert("latest".into(), json!(found.version));
    state.insert("canInstall".into(), json!(can_install));
    if let Some(message) = unsafe_folder {
        state.insert("message".into(), json!(message));
    }
    Ok(Value::Object(state))
}

fn check(context: &mut Context, program: &Path, layout: Option<&Layout>) -> Result<i32> {
    let state = match context.call("update.check", []) {
        Ok(state) => state,
        Err(error) if error.is("NOT_RUNNING") || error.is("UNSUPPORTED") => check_here(context, program, layout)?,
        Err(error) => return Err(error),
    };
    if !context.json && state.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'status')"));
    }
    let said = if string(get(&state, "status")) == Some("available") {
        let rest = if crate::jsv::yes(get(&state, "canInstall")) {
            " Install it with `botkins update`.".to_owned()
        } else {
            let why = get(&state, "message").filter(|message| !message.is_null()).map(js::string).unwrap_or_else(|| {
                if layout.is_some() {
                    "It has no terminal host build this copy can install by itself.".to_owned()
                } else {
                    unmanaged(context.env.get("BOTKINS_IMAGE"))
                }
            });
            format!(" {why}")
        };
        format!("Botkins {} is available (this is {}).{rest}", show(get(&state, "latest")), show(get(&state, "current")))
    } else {
        format!("Botkins {} is the latest release.", show(get(&state, "current")))
    };
    context.print(&state, said);
    Ok(Exit::OK)
}

/// The update, with what it says shown as it goes.
fn install_latest(context: &mut Context, program: &Path, layout: Option<Layout>, services: Option<&dyn Managed>) -> Result<install::Applied> {
    let (tell, mut lines) = tokio::sync::mpsc::unbounded_channel::<String>();
    let say = move |line: &str| {
        let _ = tell.send(line.to_owned());
    };
    let host = Host::real();
    let report = |record: &Value| {
        if let Some(layout) = &layout {
            write_last_update(&host, &layout.install_root, record, Path::new("/"));
        }
    };
    let latest = FromGithub;
    let fetch = Http::new("Botkins");
    let verifier = Gpgv::release();
    let refresh = ByTheNewVersion { env: context.env.0.iter().map(|(key, value)| (key.clone(), value.clone())).collect() };
    let shape = Shape::default();
    let scratch: PathBuf = context.env.get_nonempty("TMPDIR").map_or_else(|| PathBuf::from("/tmp"), PathBuf::from);
    let apply = Apply {
        entry: program,
        manager: services,
        say: &say,
        report: &report,
        image: context.env.get_nonempty("BOTKINS_IMAGE").map(str::to_owned),
        platform: current_platform(),
        arch: current_arch(),
        latest: &latest,
        fetch: &fetch,
        verifier: &verifier,
        base: RELEASES,
        health: Duration::from_secs(30),
        poll: Duration::from_secs(1),
        check_owner: uid() == 0,
        host: &host,
        refresh: &refresh,
        shape: &shape,
        scratch: &scratch,
        key_file: "desktop/linux-service/botkins-release.asc",
        after: None,
    };
    let done = wait(async {
        let work = apply_update(&apply);
        tokio::pin!(work);
        loop {
            tokio::select! {
                biased;
                Some(line) = lines.recv() => context.note(&line),
                done = &mut work => break done,
            }
        }
    })?;
    while let Ok(line) = lines.try_recv() {
        context.note(&line);
    }
    done.map_err(|error| CliError::exit(error.message(), Exit::FAILED, error.code()))
}

fn update(context: &mut Context) -> Result<i32> {
    let program = this_program()?;
    let layout = install_layout(&program);
    if context.flag("check") {
        return check(context, &program, layout.as_ref());
    }
    let services = manager(context, own_command(&program), &Said::default(), None);
    let installed = services.installed();
    // The service's request is taken up: left there, the watch would start this job again. This is the one thing
    // the root job does in the data folder, and it does it as that folder's owner.
    if context.flag("apply") {
        take_request(&Host::real(), &context.paths.root, REQUEST);
    }
    if installed.as_ref().is_some_and(|found| found.scope == Scope::System) && uid() != 0 {
        // Not root: the service is asked, and its own root job does the installing.
        let state = context.call("update.install", [])?;
        if !context.json && state.is_null() {
            return Err(CliError::new("Cannot read properties of null (reading 'status')"));
        }
        let said = if string(get(&state, "status")) == Some("current") {
            format!("Botkins {} is the latest release.", show(get(&state, "current")))
        } else {
            format!(
                "Botkins {} is being installed by the service's update job. `botkins status` shows the new version once it has restarted.",
                show(get(&state, "latest"))
            )
        };
        context.print(&state, said);
        return Ok(Exit::OK);
    }
    let managed: Option<&dyn Managed> = installed.as_ref().map(|_| &services as &dyn Managed);
    let result = install_latest(context, &program, layout, managed)?;
    let value = result.to_value();
    let said = match &result {
        install::Applied::Current { current } => format!("Botkins {current} is the latest release."),
        install::Applied::Installed { current, previous, note } => {
            let next = if managed.is_some() { " The service is running on it." } else { " Restart `botkins serve` to use it." };
            let note = note.as_ref().map(|note| format!("\n{note}")).unwrap_or_default();
            format!("Botkins {current} is installed (it was {previous}).{next}{note}")
        }
    };
    context.print(&value, said);
    Ok(Exit::OK)
}
