//! Where a provider's command might be (`providers/cli-search.mjs`).
//!
//! Finding every copy is more expensive than building an environment for a child, so only setup
//! and provider lookup enumerate version managers or ask package managers about their global
//! prefixes.

use std::{collections::BTreeMap, time::Duration};

use regex::Regex;

use crate::cli::{Machine, RunOptions, binary_names, is_absolute, join, login_of, run, runnable, unquote, usual_folders};

/// An absolute path of a sensible length with no control characters.
pub fn safe_path(path: &str) -> bool {
    is_absolute(path) && bk_base::js::len(path) <= 4096 && !path.chars().any(|c| c.is_control() && (c as u32) < 0x20 || c as u32 == 0x7f)
}

/// The environment a probe runs in: nothing of the host's tokens, its socket or a running bot's variables.
pub fn probe_env(env: &BTreeMap<String, String>, home: &str, path: &str) -> BTreeMap<String, String> {
    let mut result = BTreeMap::new();
    for (key, value) in [
        ("HOME", home),
        ("PATH", path),
        ("NO_COLOR", "1"),
        ("TERM", "dumb"),
        ("PI_SKIP_VERSION_CHECK", "1"),
        ("PI_OFFLINE", "1"),
        ("DISABLE_AUTOUPDATER", "1"),
        ("OPENCODE_DISABLE_AUTOUPDATE", "1"),
        ("COREPACK_ENABLE_NETWORK", "0"),
    ] {
        result.insert(key.to_owned(), value.to_owned());
    }
    for key in [
        "APPDATA",
        "LOCALAPPDATA",
        "SystemRoot",
        "SYSTEMROOT",
        "USERPROFILE",
        "ProgramFiles",
        "TEMP",
        "TMP",
        "TMPDIR",
        "LANG",
        "XDG_CONFIG_HOME",
        "XDG_DATA_HOME",
        "VOLTA_HOME",
        "PNPM_HOME",
        "NVM_DIR",
        "NPM_CONFIG_USERCONFIG",
        "npm_config_userconfig",
        "NPM_CONFIG_PREFIX",
        "npm_config_prefix",
    ] {
        if let Some(value) = env.get(key).filter(|value| !value.is_empty()) {
            result.insert(key.to_owned(), value.clone());
        }
    }
    result
}

/// `a.localeCompare(b, "en", { numeric: true })`, for version folder names.
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    fn chunks(text: &str) -> Vec<(bool, String)> {
        let mut out: Vec<(bool, String)> = Vec::new();
        for c in text.chars() {
            let digit = c.is_ascii_digit();
            match out.last_mut() {
                Some((was, run)) if *was == digit => run.push(c),
                _ => out.push((digit, c.to_string())),
            }
        }
        out
    }
    let (left, right) = (chunks(a), chunks(b));
    for (x, y) in left.iter().zip(right.iter()) {
        let order = if x.0 && y.0 {
            let (nx, ny) = (x.1.trim_start_matches('0'), y.1.trim_start_matches('0'));
            nx.len().cmp(&ny.len()).then_with(|| nx.cmp(ny))
        } else {
            x.1.to_lowercase().cmp(&y.1.to_lowercase())
        };
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    left.len().cmp(&right.len())
}

/// The version folders in `dir` (a version manager's), newest first, each with `suffix` below it.
fn versions(dir: &str, suffix: &str, matching: &Regex) -> Vec<String> {
    if !safe_path(dir) {
        return Vec::new();
    }
    let mut entries = Vec::new();
    if let Ok(items) = std::fs::read_dir(dir) {
        for (seen, item) in items.flatten().enumerate() {
            if seen + 1 > 64 {
                break;
            }
            let name = item.file_name().to_string_lossy().into_owned();
            if matching.is_match(&name) {
                entries.push(name);
            }
        }
    }
    entries.sort_by(|a, b| natural(b, a));
    entries.into_iter().map(|name| join(&[dir, &name, suffix])).collect()
}

fn app_folders(command: &str, platform: &str, home: &str, env: &BTreeMap<String, String>, system_dirs: Option<&[String]>) -> Vec<String> {
    let Some(app) = [("codex", "Codex"), ("claude", "Claude"), ("agy", "Antigravity"), ("kiro-cli", "Kiro"), ("opencode", "OpenCode")]
        .iter()
        .find(|(name, _)| *name == command)
        .map(|(_, app)| *app)
    else {
        return Vec::new();
    };
    let var = |name: &str| env.get(name).map(String::as_str).filter(|value| !value.is_empty());
    if platform == "darwin" {
        let mut roots = vec![join(&[home, "Applications"])];
        if system_dirs.is_none() {
            roots.push("/Applications".into());
        }
        let mut out = Vec::new();
        for dir in roots {
            let resources = join(&[&dir, &format!("{app}.app"), "Contents/Resources"]);
            out.extend([resources.clone(), join(&[&resources, "bin"]), join(&[&resources, "app/bin"])]);
            // The nested CodexCLI helper has its own executable. The outer GUI's MacOS folder is never searched.
            if command == "codex" {
                out.push(join(&[&dir, "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS"]));
            }
        }
        return out;
    }
    if platform == "win32" {
        let local = var("LOCALAPPDATA").map_or_else(|| join(&[home, "AppData", "Local"]), str::to_owned);
        let mut roots = vec![join(&[&local, "Programs"])];
        if let Some(files) = var("ProgramFiles") {
            roots.push(files.to_owned());
        }
        return roots
            .into_iter()
            .filter(|root| safe_path(root))
            .flat_map(|dir| ["resources", "resources/bin", "resources/app/bin", "bin"].map(|sub| join(&[&dir, app, sub])))
            .collect();
    }
    if system_dirs.is_none() { vec![join(&["/opt", app, "resources"]), join(&["/opt", &app.to_lowercase(), "resources"])] } else { Vec::new() }
}

/// The global folders of each distinct package manager: they say where a tool they installed went.
/// For nvm the Node beside npm determines the prefix. The question is asked from home, never from
/// an open project with its own package-manager configuration.
async fn prefixes(folders: &[String], machine: &Machine) -> Vec<(String, String)> {
    let win = machine.windows();
    let mut requests = Vec::new();
    let managers: [(&str, &[&str], &str); 4] = [
        ("npm", &["prefix", "-g"], if win { "" } else { "bin" }),
        ("pnpm", &["bin", "-g"], ""),
        ("yarn", &["global", "bin"], ""),
        ("bun", &["pm", "bin", "-g"], ""),
    ];
    for (name, args, suffix) in managers {
        let mut seen = std::collections::HashSet::new();
        for dir in folders {
            let Some(file) = binary_names(name, &machine.platform).iter().map(|bin| join(&[dir, bin])).find(|path| runnable(path, &machine.platform)) else {
                continue;
            };
            let Ok(real) = bk_base::os::realpath(&file) else { continue };
            // Two symlinks to npm can select different adjacent Node installations.
            let identity = if name == "npm" {
                format!("{}:{}", real.display(), bk_base::os::realpath(dir).map(|dir| dir.display().to_string()).unwrap_or_default())
            } else {
                real.display().to_string()
            };
            if !seen.insert(identity) {
                continue;
            }
            let mut search = vec![dir.clone()];
            search.extend(folders.iter().cloned());
            let clean = probe_env(&machine.env, &machine.home, &search.join(&machine.delimiter().to_string()));
            let options = RunOptions {
                timeout: Duration::from_millis(2200),
                env: Some(clean),
                cwd: Some(machine.home.clone()),
                input: None,
                platform: machine.platform.clone(),
            };
            let args: Vec<String> = args.iter().map(|arg| (*arg).to_owned()).collect();
            let (suffix, manager) = (suffix.to_owned(), name.to_owned());
            requests.push(tokio::spawn(async move {
                // A stale package manager must not hide a working standalone CLI.
                let answer = run(&file, &args, &options).await.ok()?;
                let value = answer.stdout.trim().to_owned();
                (answer.code == Some(0) && safe_path(&value)).then(|| (join(&[&value, &suffix]), manager))
            }));
            if seen.len() >= if name == "npm" { 6 } else { 1 } {
                break;
            }
        }
    }
    let mut out = Vec::new();
    for request in requests {
        if let Ok(Some(found)) = request.await {
            out.push(found);
        }
    }
    out
}

struct Roots {
    folders: Vec<(String, String)>,
    login_path: String,
    aliases: String,
}

async fn roots(machine: &Machine, fresh: bool) -> Roots {
    let win = machine.windows();
    let delimiter = machine.delimiter();
    let login = login_of(machine, fresh).await;
    let mut folders: Vec<(String, String)> = Vec::new();
    let node_bin = Regex::new(r"(?i)[/\\]node_modules[/\\]\.bin[/\\]?$").expect("a fixed pattern");
    let add = |folders: &mut Vec<(String, String)>, dir: &str, label: &str| {
        if safe_path(dir) && !folders.iter().any(|(held, _)| held == dir) && !node_bin.is_match(dir) {
            folders.push((dir.to_owned(), label.to_owned()));
        }
    };
    for dir in machine.path_var().split(delimiter).take(96) {
        add(&mut folders, dir, "Service PATH");
    }
    for dir in login.path.split(delimiter).take(96) {
        add(&mut folders, dir, "Login PATH");
    }
    for dir in usual_folders(&machine.home, &machine.env, &machine.platform, machine.system_dirs.as_deref()) {
        add(&mut folders, &dir, "Standalone");
    }
    let var = |name: &str| machine.var(name).map(str::to_owned);
    for dir in ["PNPM_HOME", "NVM_BIN", "NVM_SYMLINK", "YARN_GLOBAL_FOLDER"].iter().filter_map(|name| var(name)) {
        add(&mut folders, &dir, "Package manager");
    }
    for name in ["NPM_CONFIG_PREFIX", "npm_config_prefix", "VOLTA_HOME", "BUN_INSTALL", "HOMEBREW_PREFIX"] {
        let Some(dir) = var(name) else { continue };
        if safe_path(&dir) {
            let shown = if win && (name == "NPM_CONFIG_PREFIX" || name == "npm_config_prefix") { dir.clone() } else { join(&[&dir, "bin"]) };
            add(&mut folders, &shown, "Package manager");
        }
    }
    let home = &machine.home;
    let data = var("XDG_DATA_HOME").unwrap_or_else(|| join(&[home, ".local/share"]));
    let version_name = Regex::new(r"^v?[0-9]").expect("a fixed pattern");
    let nvm = if win {
        versions(&var("NVM_HOME").unwrap_or_else(|| join(&[home, "AppData/Roaming/nvm"])), "", &version_name)
    } else {
        versions(&join(&[&var("NVM_DIR").unwrap_or_else(|| join(&[home, ".nvm"])), "versions/node"]), "bin", &version_name)
    };
    let sets = [
        nvm,
        versions(
            &join(&[&var("FNM_DIR").unwrap_or_else(|| join(&[&data, "fnm"])), "node-versions"]),
            if win { "installation" } else { "installation/bin" },
            &version_name,
        ),
        versions(&join(&[home, "Library/Application Support/fnm/node-versions"]), "installation/bin", &version_name),
        versions(&join(&[&var("ASDF_DATA_DIR").unwrap_or_else(|| join(&[home, ".asdf"])), "installs/nodejs"]), "bin", &version_name),
        versions(&join(&[&var("MISE_DATA_DIR").unwrap_or_else(|| join(&[&data, "mise"])), "installs/node"]), "bin", &version_name),
        versions(&join(&[&var("VOLTA_HOME").unwrap_or_else(|| join(&[home, ".volta"])), "tools/image/node"]), if win { "" } else { "bin" }, &version_name),
    ];
    for dir in sets.iter().flatten() {
        add(&mut folders, dir, "Node version manager");
    }
    if !win && machine.system_dirs.is_none() {
        for prefix in ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"] {
            add(&mut folders, &join(&[prefix, "opt/node/bin"]), "Homebrew");
        }
    }
    let existing: Vec<String> = folders.iter().filter(|(dir, _)| std::path::Path::new(dir).exists()).map(|(dir, _)| dir.clone()).collect();
    for (dir, label) in prefixes(&existing, machine).await {
        add(&mut folders, &dir, &label);
    }
    Roots { folders, login_path: login.path, aliases: login.aliases }
}

/// A file that may be the provider's command.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Found {
    pub path: String,
    /// Where it was found: "Service PATH", "Login PATH", "Standalone", "npm", …
    pub source: String,
    pub bundled: bool,
}

/// What the search found.
#[derive(Clone, Debug)]
pub struct Search {
    pub files: Vec<Found>,
    pub folders: Vec<String>,
    pub login_path: String,
    pub delimiter: char,
    /// Whether the login shell has an alias for the command: Botkins never hides or replaces it.
    pub alias: bool,
}

/// Every copy of `command` there may be on this computer.
pub async fn provider_search(command: &str, machine: &Machine, aliases: Option<&str>, npm_package: Option<&str>, fresh: bool) -> Search {
    let Roots { folders, login_path, aliases: shell_aliases } = roots(machine, fresh).await;
    let delimiter = machine.delimiter();
    let mut files: Vec<Found> = Vec::new();
    let add = |files: &mut Vec<Found>, file: &str, source: &str, bundled: bool| {
        if !safe_path(file) {
            return;
        }
        if let Some(held) = files.iter_mut().find(|held| held.path == file) {
            if bundled {
                held.bundled = true;
                held.source = source.to_owned();
            }
            return;
        }
        if std::fs::symlink_metadata(file).is_ok() {
            files.push(Found { path: file.to_owned(), source: source.to_owned(), bundled });
        }
    };
    let mut alias = false;
    let line = Regex::new(r"^(?:alias )?([0-9A-Za-z_.-]+)=(.*)$").expect("a fixed pattern");
    let absolute = Regex::new(r"^/[0-9A-Za-z_ .+/@-]+$").expect("a fixed pattern");
    let plain = Regex::new(r"^[0-9A-Za-z_.-]+$").expect("a fixed pattern");
    for text in aliases.unwrap_or(&shell_aliases).split('\n') {
        let Some(found) = line.captures(text) else { continue };
        if &found[1] != command {
            continue;
        }
        alias = true;
        let value = unquote(&found[2]);
        if absolute.is_match(&value) {
            add(&mut files, &value, "Login alias", false);
        } else if plain.is_match(&value) && !value.starts_with('.') {
            for (dir, _) in &folders {
                add(&mut files, &join(&[dir, &value]), "Login alias", false);
            }
        }
    }
    let bin_folder = Regex::new(r"[/\\]bin$").expect("a fixed pattern");
    for (dir, label) in &folders {
        let names = binary_names(command, &machine.platform);
        for bin in &names {
            add(&mut files, &join(&[dir, bin]), label, false);
        }
        if machine.windows() {
            add(&mut files, &join(&[dir, &format!("{command}.ps1")]), label, false);
        }
        // A partial npm installation may still have its package but no link. Don't overwrite it.
        if let Some(package) = npm_package
            && (machine.windows() || bin_folder.is_match(dir))
        {
            let package_dir = join(&[dir, if machine.windows() { "" } else { "../lib" }, "node_modules", package]);
            if std::path::Path::new(&join(&[&package_dir, "package.json"])).exists()
                && !names.iter().any(|bin| files.iter().any(|held| held.path == join(&[dir, bin])))
                && !files.iter().any(|held| held.path == join(&[dir, &format!("{command}.ps1")]))
            {
                add(&mut files, &package_dir, "npm (missing command)", false);
            }
        }
    }
    for dir in app_folders(command, &machine.platform, &machine.home, &machine.env, machine.system_dirs.as_deref()) {
        for bin in binary_names(command, &machine.platform) {
            add(&mut files, &join(&[&dir, &bin]), "App bundle", true);
        }
    }
    if command == "claude" {
        let version_name = Regex::new(r"^v?[0-9]").expect("a fixed pattern");
        for file in versions(&join(&[&machine.home, ".local/share/claude/versions"]), "", &version_name) {
            add(&mut files, &file, "Standalone", false);
        }
    }
    Search { files, folders: folders.into_iter().map(|(dir, _)| dir).collect(), login_path, delimiter, alias }
}
