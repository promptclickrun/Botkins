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
    input::{ask, confirm, edit},
    jsv::{get, items, join, show, string, yes},
    output::{CliError, Exit, Result, table, usage},
};
use bk_base::{Value, js, json};
use bk_care::{
    moved,
    preview::{
        Files, Newest, OPENS_BACK_TO, discard_before_preview, go_back_warning, is_javascript, on_preview, preview_backup_path, preview_release,
        save_before_preview, way_back, with_preview,
    },
    release::{latest_release, named_release},
    web::Net,
};
use bk_service::{
    install::{
        self, Apply, Latest, Layout, Managed, NO_WAY_BACK, Previews, REQUEST, Refresh, Release, Shape, apply_update, asked_back, asset_name, current_arch,
        current_platform, install_layout, is_newer, not_root_owned, not_root_owned_words, preview_files, take_request, unmanaged, write_last_update,
    },
    manager::Scope,
    release::{Gpgv, Http, RELEASES},
    rights::{Host, as_owner_of},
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
        ("update", Node::leaf("Install the latest signed release", "botkins update [--check | --apply] [--back [--yes]] [--dismiss-copy]", update)
                .options(vec![Opt::flag("check", "Only say whether there is a newer release"), Opt::flag("apply", "Install now, in this process (what the service's own update job runs)"), Opt::flag("back", "Go back to the release before this one, where that is offered"), Opt::flag("yes", "Don't ask first. For --back"), Opt::flag("dismiss-copy", "Stop saying that no copy of your data could be saved")])
                .details("An update is taken only from the project's own releases, and only when its checksums carry the Botkins release key's signature (GnuPG checks it). The new version is unpacked beside the old one and the service restarts on it; if it doesn't stay up, the old one is put back. For the whole computer's service, run it as root (with sudo). Preview builds: `botkins config set updates.preview on`. Before the first one, a copy of your data is saved. `--back` goes to the latest stable release from a preview, or to the last release before this host for whoever came from there. It opens your data as it is now and restores no copy.")),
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
        Box::pin(async { latest_release(&Net::new(), None, false).await.map_err(|cause| bk_base::Error::new(cause.message())) })
    }

    fn named(&self, version: String) -> Pin<Box<dyn Future<Output = bk_base::Result<Release>> + Send + '_>> {
        Box::pin(async move { named_release(&Net::new(), &version, false).await.map_err(|cause| bk_base::Error::new(cause.message())) })
    }

    fn previews(&self, after: String, files: Files) -> Pin<Box<dyn Future<Output = bk_base::Result<Newest>> + Send + '_>> {
        Box::pin(async move { preview_release(&Net::new(), None, &after, &files).await.map_err(|cause| bk_base::Error::new(cause.message())) })
    }
}

/// A switch of the config, read with the data folder owner's rights: the root job reads it too.
/// A config that can't be read switches nothing on.
fn switched_on(context: &Context, key: &str) -> bool {
    let read = || Ok(config::load(&context.paths.config).ok().and_then(|(value, _)| config::read(&value, key).cloned()));
    as_owner_of(Host::real().identity.as_ref(), &context.paths.root, read).ok().flatten() == Some(json!(true))
}

/// The preview builds switch.
fn preview_switch(context: &Context) -> bool {
    switched_on(context, "updates.preview")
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

/// What there is to install, asked from here when no service is running to ask.
fn ask_releases(context: &Context, program: &Path, layout: Option<&Layout>) -> Result<Value> {
    let preview = preview_switch(context);
    let (stable, release, note) = wait(async {
        let stable = FromGithub.latest().await?;
        let (release, note) = if preview {
            let files = preview_files(current_platform(), current_arch());
            with_preview(stable.clone(), &context.version, |after| FromGithub.previews(after, files)).await
        } else {
            (stable.clone(), None)
        };
        Ok::<_, bk_base::Error>((stable, release, note))
    })?
    .map_err(|error| CliError::new(error.message()))?;
    let newer = is_newer(&release.version, &context.version)?;
    // The whole computer's install is updated by root, only into a folder that is root's alone: said here too.
    let unsafe_folder = layout.filter(|_| newer && system_service(context, program)).and_then(|layout| {
        not_root_owned(&layout.install_root, Path::new("/")).map(|found| not_root_owned_words(&found, &layout.install_root.display().to_string()))
    });
    // No data folder yet: no copy either.
    let (backup, copy, came_from) = as_owner_of(Host::real().identity.as_ref(), &context.paths.root, || {
        let data = &context.paths.data_dir;
        Ok((preview_backup_path(data), moved::shown(data), moved::came_from(data)))
    })
    .unwrap_or_default();
    // As the service offers it (`AppUpdates::earlier`).
    let earlier = way_back(&context.version, &stable.version, OPENS_BACK_TO)
        .filter(|to| layout.is_some() && ((!preview && *to == stable.version) || (is_javascript(to) && came_from.is_some())));
    let can_install =
        newer && layout.is_some() && unsafe_folder.is_none() && release.assets.contains(&asset_name(&release.version, current_platform(), current_arch())?);
    let mut state = bk_base::Map::new();
    state.insert("status".into(), json!(if newer { "available" } else { "current" }));
    state.insert("current".into(), json!(context.version));
    state.insert("latest".into(), json!(release.version));
    state.insert("canInstall".into(), json!(can_install));
    if let Some(message) = &unsafe_folder {
        state.insert("message".into(), json!(message));
    }
    if layout.is_some() {
        state.insert("preview".into(), json!(preview));
    }
    if let Some(backup) = &backup {
        state.insert("backup".into(), json!(backup));
    }
    if let Some(copy) = copy {
        state.insert("dataCopy".into(), copy);
    }
    if let Some(note) = note {
        state.insert("previewNote".into(), json!(note));
    }
    if newer && on_preview(&release.version, &stable.version) {
        state.insert("latestIsPreview".into(), json!(true));
    }
    if on_preview(&context.version, &stable.version) {
        state.insert("currentIsPreview".into(), json!(true));
    }
    if let Some(to) = earlier {
        let mut back = json!({"version": to, "canInstall": unsafe_folder.is_none()});
        let mut warning = go_back_warning(&context.version, &to, OPENS_BACK_TO, backup.as_deref());
        if is_javascript(&to) && switched_on(context, "updates.auto") {
            let data = warning.unwrap_or_else(|| "Your data stays as it is now.".to_owned());
            warning = Some(format!("{data} Botkins stops installing updates by itself, so that {to} stays."));
        }
        if let Some(warning) = warning {
            back["warning"] = json!(warning);
        }
        state.insert("back".into(), back);
    }
    Ok(Value::Object(state))
}

/// The service's answer, or the same asked from here when no service is running.
fn update_state(context: &mut Context, program: &Path, layout: Option<&Layout>) -> Result<Value> {
    match context.call("update.check", []) {
        Err(error) if error.is("NOT_RUNNING") || error.is("UNSUPPORTED") => ask_releases(context, program, layout),
        answer => answer,
    }
}

/// `botkins update --check`, in words.
fn offered(state: &Value, layout: Option<&Layout>, image: Option<&str>) -> String {
    let text = |value: Option<&Value>| value.filter(|value| !value.is_null()).map(js::string);
    let (latest, current) = (show(get(state, "latest")), show(get(state, "current")));
    let mut lines = vec![if string(get(state, "status")) == Some("available") {
        let name = if yes(get(state, "latestIsPreview")) { format!("Preview {latest}") } else { format!("Botkins {latest}") };
        let rest = if yes(get(state, "canInstall")) {
            "Install it with `botkins update`.".to_owned()
        } else {
            text(get(state, "message")).unwrap_or_else(|| {
                if layout.is_some() { "It has no terminal host build this copy can install by itself.".to_owned() } else { unmanaged(image) }
            })
        };
        format!("{name} is available (this is {current}). {rest}")
    } else {
        format!("Botkins {current}{}", if yes(get(state, "currentIsPreview")) { " is up to date." } else { " is the latest release." })
    }];
    if let Some(note) = text(get(state, "previewNote")).filter(|note| !note.is_empty()) {
        lines.push(note);
    }
    if let Some(back) = get(state, "back").filter(|back| back.is_object()) {
        lines.push(format!("To go back to {}: `botkins update --back`.", show(get(back, "version"))));
    }
    if let Some(backup) = text(get(state, "backup")).filter(|backup| !backup.is_empty()) {
        lines.push(format!("The last copy of your data is in {backup}."));
    }
    match get(state, "dataCopy").and_then(|copy| string(get(copy, "state"))) {
        Some("saving") => lines.push("A copy of your data from the release before is being saved.".to_owned()),
        Some("failed") => {
            lines.extend(get(state, "dataCopy").and_then(|copy| text(get(copy, "message"))));
            lines.push("If you don't need it: `botkins update --dismiss-copy`.".to_owned());
        }
        _ => {}
    }
    lines.join("\n")
}

fn check(context: &mut Context, program: &Path, layout: Option<&Layout>) -> Result<i32> {
    let state = update_state(context, program, layout)?;
    if !context.json && state.is_null() {
        return Err(CliError::new("Cannot read properties of null (reading 'status')"));
    }
    let said = offered(&state, layout, context.env.get("BOTKINS_IMAGE"));
    context.print(&state, said);
    Ok(Exit::OK)
}

/// The update, with what it says shown as it goes.
fn install_latest(context: &mut Context, program: &Path, layout: Option<Layout>, services: Option<&dyn Managed>, back: bool) -> Result<install::Applied> {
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
    // The copy of the data is made with the rights of whoever the data is.
    let paths = context.paths.clone();
    let save = |from: &str, to: &str| {
        as_owner_of(host.identity.as_ref(), &paths.root, || save_before_preview(&paths.data_dir, std::slice::from_ref(&paths.config), from, to))
    };
    let discard = |copy: &Path| as_owner_of(host.identity.as_ref(), &paths.root, || discard_before_preview(copy));
    let auto = switched_on(context, "updates.auto");
    let stay = |stays: bool| {
        let written = || {
            let refused = |error: config::Refused| bk_base::Error::new(error.message);
            let (now, _) = config::load(&paths.config).map_err(refused)?;
            let next = config::with_setting(&now, "updates.auto", json!(!stays)).map_err(bk_base::Error::new)?;
            config::save(&paths.config, &next).map(drop).map_err(refused)
        };
        if auto && let Err(error) = as_owner_of(host.identity.as_ref(), &paths.root, written) {
            say(&format!("`updates.auto` could not be switched {}: {}", if stays { "off" } else { "on again" }, error.message()));
        }
    };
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
        preview: Some(Previews { on: preview_switch(context), save: &save, discard: &discard }),
        back,
        stay: &stay,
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
    if context.flag("dismiss-copy") {
        let paths = context.paths.clone();
        as_owner_of(Host::real().identity.as_ref(), &paths.root, || moved::dismiss(&paths.data_dir)).map_err(|error| CliError::new(error.message()))?;
        context.print(&json!({"dismissed": true}), "Botkins doesn't mention the copy again, and doesn't try to save it.".to_owned());
        return Ok(Exit::OK);
    }
    if context.flag("check") {
        return check(context, &program, layout.as_ref());
    }
    let services = manager(context, own_command(&program), &Said::default(), None);
    let installed = services.installed();
    let applying = context.flag("apply");
    // The service's job has no --back of its own: the request says which was asked for.
    let back = context.flag("back") || (applying && asked_back(&Host::real(), &context.paths.root, REQUEST));
    // The service's request is taken up: left there, the watch would start this job again. This is the one thing
    // the root job does in the data folder, and it does it as that folder's owner.
    if applying {
        take_request(&Host::real(), &context.paths.root, REQUEST);
    }
    // Asked by a person: what can't be promised is said before the yes.
    if back && !applying {
        let state = update_state(context, &program, layout.as_ref())?;
        let Some(offer) = get(&state, "back").filter(|offer| offer.is_object()).cloned() else {
            let words = if yes(get(&state, "preview")) {
                "Switch preview builds off first: botkins config set updates.preview off.".to_owned()
            } else {
                format!("There is no earlier release to go back to from Botkins {}.", show(get(&state, "current")))
            };
            return Err(CliError::exit(words, Exit::FAILED, Some(NO_WAY_BACK)));
        };
        if let Some(warning) = string(get(&offer, "warning")).filter(|warning| !warning.is_empty()) {
            context.note(warning);
        }
        if !confirm(context, &format!("Go back to Botkins {}?", show(get(&offer, "version"))))? {
            return Ok(Exit::FAILED);
        }
    }
    if installed.as_ref().is_some_and(|found| found.scope == Scope::System) && uid() != 0 {
        // Not root: the service is asked, and its own root job does the installing.
        let state = context.call(if back { "update.back" } else { "update.install" }, [])?;
        if !context.json && state.is_null() {
            return Err(CliError::new("Cannot read properties of null (reading 'status')"));
        }
        let said = if !back && string(get(&state, "status")) == Some("current") {
            format!("Botkins {} is the latest release.", show(get(&state, "current")))
        } else {
            let wanted = get(&state, "back").filter(|_| back).and_then(|offer| get(offer, "version"));
            format!(
                "Botkins {} is being installed by the service's update job. `botkins status` shows the new version once it has restarted.",
                show(wanted.or_else(|| get(&state, "latest")))
            )
        };
        context.print(&state, said);
        return Ok(Exit::OK);
    }
    let managed: Option<&dyn Managed> = installed.as_ref().map(|_| &services as &dyn Managed);
    let result = install_latest(context, &program, layout, managed, back)?;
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
