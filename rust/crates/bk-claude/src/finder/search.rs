//! Where Claude Code may be: the folders of the service, of the login shell and of the usual
//! installers, and the files in them (providers/cli-search.mjs, and `usualFolders`, `loginShell`,
//! `binaryNames` of providers/cli.mjs).

use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        LazyLock,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};

use bk_base::js;
use futures_util::future::join_all;
use regex::Regex;
use tokio::sync::Mutex;

use super::{
    Context, Platform,
    run::{RunOptions, run},
};
use crate::{command::Env, launch::runnable};

/// How a folder or file was found; shown to the person.
pub type Label = &'static str;

/// A file that may be Claude Code.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Entry {
    pub path: String,
    pub source: Label,
    pub bundled: bool,
}

/// Everything the search found.
#[derive(Debug)]
pub struct Search {
    pub files: Vec<Entry>,
    pub folders: Vec<String>,
    pub login_path: String,
    pub delimiter: &'static str,
    /// Whether the login shell has an alias for the command.
    pub alias: bool,
}

/// An absolute path of a sane size without control characters.
pub fn safe_path(path: &str) -> bool {
    Path::new(path).is_absolute() && js::len(path) <= 4096 && !path.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}')
}

/// The environment of a probe: no provider token, no host socket, nothing of a running bot.
pub fn probe_env(env: &Env, home: &str, path: &str) -> Env {
    let mut result: Env = [
        ("HOME", home),
        ("PATH", path),
        ("NO_COLOR", "1"),
        ("TERM", "dumb"),
        ("PI_SKIP_VERSION_CHECK", "1"),
        ("PI_OFFLINE", "1"),
        ("DISABLE_AUTOUPDATER", "1"),
        ("OPENCODE_DISABLE_AUTOUPDATE", "1"),
        ("COREPACK_ENABLE_NETWORK", "0"),
    ]
    .into_iter()
    .map(|(key, value)| (key.to_owned(), value.to_owned()))
    .collect();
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

fn set<'a>(env: &'a Env, key: &str) -> Option<&'a str> {
    env.get(key).map(String::as_str).filter(|value| !value.is_empty())
}

fn joined(base: &str, parts: &[&str]) -> String {
    let mut path = PathBuf::from(base);
    for part in parts.iter().filter(|part| !part.is_empty()) {
        path.push(part);
    }
    path.to_string_lossy().into_owned()
}

/// Where command-line tools are usually installed, for an app that was not started from a shell.
pub fn usual_folders(home: &str, env: &Env, platform: Platform, system_dirs: Option<&[String]>) -> Vec<String> {
    let at = |parts: &[&str]| joined(home, parts);
    let own = |list: &[&str]| list.iter().map(|dir| (*dir).to_owned()).collect::<Vec<_>>();
    if platform == Platform::Windows {
        let roaming = set(env, "APPDATA").map_or_else(|| at(&["AppData", "Roaming"]), str::to_owned);
        let local = set(env, "LOCALAPPDATA").map_or_else(|| at(&["AppData", "Local"]), str::to_owned);
        let system = system_dirs.map_or_else(
            || {
                vec![
                    joined(set(env, "ProgramFiles").unwrap_or("C:\\Program Files"), &["nodejs"]),
                    joined(set(env, "ProgramData").unwrap_or("C:\\ProgramData"), &["chocolatey", "bin"]),
                ]
            },
            <[String]>::to_vec,
        );
        let mut list = vec![
            joined(&roaming, &["npm"]),
            joined(&local, &["Programs"]),
            at(&["scoop", "shims"]),
            at(&["AppData", "Local", "Microsoft", "WinGet", "Links"]),
            at(&["AppData", "Local", "pnpm"]),
        ];
        list.extend(system);
        list.extend([
            at(&[".local", "bin"]),
            at(&[".bun", "bin"]),
            at(&[".volta", "bin"]),
            at(&["AppData", "Local", "Volta", "bin"]),
            at(&[".opencode", "bin"]),
        ]);
        return list;
    }
    let mut list = vec![at(&[".local", "bin"]), at(&["bin"])];
    match system_dirs {
        Some(dirs) => list.extend(dirs.iter().cloned()),
        None => list.extend(own(&["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"])),
    }
    list.extend([
        at(&[".npm-global", "bin"]),
        at(&[".bun", "bin"]),
        at(&[".cargo", "bin"]),
        at(&[".volta", "bin"]),
        at(&[".asdf", "shims"]),
        at(&[".local", "share", "mise", "shims"]),
        at(&[".yarn", "bin"]),
        at(&[".opencode", "bin"]),
        at(&[".claude", "local"]),
        at(&[".codex", "bin"]),
        at(&[".kiro", "bin"]),
        at(&[".antigravity", "bin"]),
        at(&["Library", "pnpm"]),
        at(&[".local", "share", "pnpm"]),
    ]);
    list
}

/// The file names a program has: Windows adds an extension.
pub fn binary_names(name: &str, platform: Platform) -> Vec<String> {
    if platform == Platform::Windows { ["exe", "cmd", "bat"].iter().map(|extension| format!("{name}.{extension}")).collect() } else { vec![name.to_owned()] }
}

/// The first runnable file called `name` in `folders`.
pub fn find_binary(name: &str, folders: &[String], platform: Platform) -> Option<String> {
    let windows = platform == Platform::Windows;
    for folder in folders {
        for file in binary_names(name, platform) {
            let path = joined(folder, &[&file]);
            if runnable(Path::new(&path), windows) {
                return Some(path);
            }
        }
    }
    None
}

/// The PATH of the person's login shell and its aliases.
#[derive(Clone, Debug, Default)]
pub struct LoginShell {
    pub path: String,
    pub aliases: String,
}

static ALIAS_LINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:alias )?([A-Za-z0-9_.-]+)=([^\r\u{2028}\u{2029}]*)\z").expect("a fixed pattern"));
static SIMPLE_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(?:[A-Za-z0-9_.-]+|/[A-Za-z0-9_ .+/@-]+)\z").expect("a fixed pattern"));
static ABSOLUTE_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^/[A-Za-z0-9_ .+/@-]+\z").expect("a fixed pattern"));
static NAME_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_.-]+\z").expect("a fixed pattern"));

/// `'x'` or `"x"` without its quotes.
fn unquoted(value: &str) -> &str {
    let mut chars = value.chars();
    match (chars.next(), chars.next_back()) {
        (Some(open @ ('\'' | '"')), Some(close)) if open == close && value.len() >= 2 => &value[1..value.len() - 1],
        _ => value,
    }
}

static SHELL_WAS_READ: AtomicU64 = AtomicU64::new(0);
static SHELL: LazyLock<Mutex<Option<LoginShell>>> = LazyLock::new(|| Mutex::new(None));

/// The login shell's PATH and simple aliases. One shell is asked at a time; its answer is kept
/// until `refresh` asks again. An app opened from the Dock or Finder has a short PATH, so tools
/// installed with a version manager are only found this way.
pub async fn login_shell(refresh: bool) -> LoginShell {
    let seen = SHELL_WAS_READ.load(Ordering::SeqCst);
    let mut kept = SHELL.lock().await;
    // Someone else read it while this call waited: share that answer, as the JavaScript does.
    let shared = SHELL_WAS_READ.load(Ordering::SeqCst) != seen;
    if let Some(answer) = kept.as_ref().filter(|_| !refresh || shared) {
        return answer.clone();
    }
    let answer = read_login_shell().await;
    *kept = Some(answer.clone());
    SHELL_WAS_READ.fetch_add(1, Ordering::SeqCst);
    answer
}

async fn read_login_shell() -> LoginShell {
    let none = LoginShell::default();
    if cfg!(windows) {
        let root = std::env::var("SystemRoot").ok().filter(|root| !root.is_empty()).unwrap_or_else(|| "C:\\Windows".to_owned());
        let shell = joined(&root, &["System32", "WindowsPowerShell", "v1.0", "powershell.exe"]);
        let command = "[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); [Console]::Write([Environment]::GetEnvironmentVariable('Path','Machine') + ';' + [Environment]::GetEnvironmentVariable('Path','User'))";
        let env = Env::new();
        let options = RunOptions { timeout: Duration::from_secs(4), env: &env, cwd: None, windows: true };
        return match run(&shell, &["-NoProfile", "-NonInteractive", "-Command", command], &options).await {
            Ok(output) if output.code == Some(0) => LoginShell { path: js::trim(&output.stdout).to_owned(), aliases: String::new() },
            _ => none,
        };
    }
    let Some(shell) = std::env::var("SHELL").ok().filter(|shell| Path::new(shell).is_absolute()) else { return none };
    let Some(home) = std::env::var("HOME").ok().filter(|home| !home.is_empty()) else { return none };
    const MARK: &str = "__BOTKINS_PATH__";
    let mut env: Env = [("HOME", home.as_str()), ("SHELL", shell.as_str()), ("TERM", "dumb"), ("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")]
        .into_iter()
        .map(|(key, value)| (key.to_owned(), value.to_owned()))
        .collect();
    for key in ["USER", "LOGNAME"] {
        if let Ok(value) = std::env::var(key) {
            env.insert(key.to_owned(), value);
        }
    }
    let script = format!("printf \"%s%s%s\" \"{MARK}\" \"$PATH\" \"{MARK}\"; alias");
    let options = RunOptions { timeout: Duration::from_secs(4), env: &env, cwd: Some(Path::new(&home)), windows: false };
    // The login shell's own exit code does not matter: a profile may end badly after printing.
    let Ok(output) = run(&shell, &["-ilc", &script], &options).await else { return none };
    let mut text = output.stdout;
    if text.len() > 128 * 1024 {
        let mut end = 128 * 1024;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    let mut parts = text.split(MARK).skip(1);
    let path = parts.next().unwrap_or("").to_owned();
    let aliases = parts.next().unwrap_or("");
    let mut commands = Vec::new();
    for line in aliases.split('\n') {
        let Some(found) = ALIAS_LINE.captures(line) else { continue };
        // Keep simple command names or absolute paths only. A compound alias is a conflict,
        // never shell text to evaluate or retain as part of a candidate.
        let value = unquoted(&found[2]);
        commands.push(format!("{}={}", &found[1], if SIMPLE_VALUE.is_match(value) { value } else { "" }));
    }
    LoginShell { path, aliases: commands.join("\n") }
}

/// Numbers inside names compare as numbers ("v10" after "v9"), as `localeCompare` with `numeric` does.
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    fn pieces(text: &str) -> Vec<(bool, String)> {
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
    let (left, right) = (pieces(a), pieces(b));
    for (x, y) in left.iter().zip(&right) {
        let order = match (x.0, y.0) {
            (true, true) => {
                let (p, q) = (x.1.trim_start_matches('0'), y.1.trim_start_matches('0'));
                p.len().cmp(&q.len()).then_with(|| p.cmp(q))
            }
            (true, false) => std::cmp::Ordering::Less,
            (false, true) => std::cmp::Ordering::Greater,
            (false, false) => x.1.to_lowercase().cmp(&y.1.to_lowercase()).then_with(|| y.1.cmp(&x.1)),
        };
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    left.len().cmp(&right.len())
}

/// The folders named like versions ("v22.1.0", "2.1.3") in `dir`, newest first, each with `suffix` below it.
/// At most 64 entries are read.
fn versions(dir: &str, suffix: &str) -> Vec<String> {
    if !safe_path(dir) {
        return Vec::new();
    }
    let Ok(listing) = fs::read_dir(dir) else { return Vec::new() };
    let mut names: Vec<String> = listing
        .take(64)
        .filter_map(Result::ok)
        .filter_map(|item| item.file_name().into_string().ok())
        .filter(|name| name.strip_prefix('v').unwrap_or(name).starts_with(|c: char| c.is_ascii_digit()))
        .collect();
    names.sort_by(|a, b| natural(b, a));
    names.iter().map(|name| joined(dir, &[name, suffix])).collect()
}

fn app_folders(command: &str, platform: Platform, home: &str, env: &Env, system_dirs: Option<&[String]>) -> Vec<String> {
    // Claude Code is the only command this crate looks for, and its app is "Claude".
    let app = match command {
        "codex" => "Codex",
        "claude" => "Claude",
        _ => return Vec::new(),
    };
    match platform {
        Platform::Darwin => {
            let mut roots = vec![joined(home, &["Applications"])];
            if system_dirs.is_none() {
                roots.push("/Applications".to_owned());
            }
            roots
                .iter()
                .flat_map(|dir| {
                    let resources = joined(dir, &[&format!("{app}.app"), "Contents", "Resources"]);
                    vec![resources.clone(), joined(&resources, &["bin"]), joined(&resources, &["app", "bin"])]
                })
                .collect()
        }
        Platform::Windows => {
            let local = set(env, "LOCALAPPDATA").map_or_else(|| joined(home, &["AppData", "Local"]), str::to_owned);
            [Some(joined(&local, &["Programs"])), set(env, "ProgramFiles").map(str::to_owned)]
                .into_iter()
                .flatten()
                .filter(|dir| safe_path(dir))
                .flat_map(|dir| ["resources", "resources/bin", "resources/app/bin", "bin"].map(|sub| joined(&dir, &[app, sub])))
                .collect()
        }
        Platform::Linux => {
            if system_dirs.is_none() {
                vec![joined("/opt", &[app, "resources"]), joined("/opt", &[&app.to_lowercase(), "resources"])]
            } else {
                Vec::new()
            }
        }
    }
}

/// The package managers' own global folders. Each distinct npm is asked, not just the first on PATH; the Node beside
/// npm decides its prefix. The question is asked from home, never from a project with its own configuration.
async fn prefixes(folders: &[String], context: &Context, delimiter: &str) -> Vec<(String, Label)> {
    let windows = context.platform == Platform::Windows;
    let mut requests = Vec::new();
    let managers: [(&str, &[&str], &str); 4] = [
        ("npm", &["prefix", "-g"], if windows { "" } else { "bin" }),
        ("pnpm", &["bin", "-g"], ""),
        ("yarn", &["global", "bin"], ""),
        ("bun", &["pm", "bin", "-g"], ""),
    ];
    for (name, args, suffix) in managers {
        let mut seen = HashSet::new();
        for dir in folders {
            let Some(file) = binary_names(name, context.platform).iter().map(|bin| joined(dir, &[bin])).find(|path| runnable(Path::new(path), windows)) else {
                continue;
            };
            let Ok(real) = bk_base::os::realpath(&file) else { continue };
            // Two links to npm can select different Node installations beside them.
            let identity = if name == "npm" {
                format!("{}:{}", real.display(), bk_base::os::realpath(dir).map(|folder| folder.display().to_string()).unwrap_or_default())
            } else {
                real.display().to_string()
            };
            if !seen.insert(identity) {
                continue;
            }
            let path: Vec<&str> = std::iter::once(dir.as_str()).chain(folders.iter().map(String::as_str)).collect();
            let clean = probe_env(&context.env, &context.home, &path.join(delimiter));
            let (home, platform_windows, suffix) = (context.home.clone(), windows, suffix.to_owned());
            requests.push(async move {
                let options = RunOptions { timeout: Duration::from_millis(2200), env: &clean, cwd: Some(Path::new(&home)), windows: platform_windows };
                // A stale package manager must not hide a working standalone CLI.
                let answer = run(&file, args, &options).await.ok()?;
                let value = js::trim(&answer.stdout).to_owned();
                (answer.code == Some(0) && safe_path(&value)).then(|| (joined(&value, &[&suffix]), name))
            });
            if seen.len() >= if name == "npm" { 6 } else { 1 } {
                break;
            }
        }
    }
    join_all(requests).await.into_iter().flatten().collect()
}

/// The folders to look in, each once, in the order they were found.
#[derive(Default)]
struct Folders {
    list: Vec<(String, Label)>,
    known: HashSet<String>,
}

impl Folders {
    fn add(&mut self, dir: &str, label: Label) {
        let lowered = dir.trim_end_matches(['/', '\\']).to_lowercase().replace('\\', "/");
        // A folder of a project's own commands is not where an installed one lives.
        if safe_path(dir) && !self.known.contains(dir) && !lowered.ends_with("/node_modules/.bin") {
            self.known.insert(dir.to_owned());
            self.list.push((dir.to_owned(), label));
        }
    }
}

struct Roots {
    folders: Vec<(String, Label)>,
    login: LoginShell,
    delimiter: &'static str,
}

async fn roots(context: &Context, fresh: bool) -> Roots {
    let windows = context.platform == Platform::Windows;
    let delimiter = if windows { ";" } else { ":" };
    let env = &context.env;
    let login = if context.shell && context.login_path.is_none() {
        login_shell(fresh).await
    } else {
        LoginShell { path: context.login_path.clone().unwrap_or_default(), aliases: String::new() }
    };
    let mut folders = Folders::default();
    let service = env.get("PATH").or_else(|| env.get("Path")).map_or("", String::as_str);
    for dir in service.split(delimiter).take(96) {
        folders.add(dir, "Service PATH");
    }
    for dir in login.path.split(delimiter).take(96) {
        folders.add(dir, "Login PATH");
    }
    for dir in usual_folders(&context.home, env, context.platform, context.system_dirs.as_deref()) {
        folders.add(&dir, "Standalone");
    }
    for key in ["PNPM_HOME", "NVM_BIN", "NVM_SYMLINK", "YARN_GLOBAL_FOLDER"] {
        if let Some(dir) = set(env, key) {
            folders.add(dir, "Package manager");
        }
    }
    for key in ["NPM_CONFIG_PREFIX", "npm_config_prefix", "VOLTA_HOME", "BUN_INSTALL", "HOMEBREW_PREFIX"] {
        let Some(dir) = set(env, key).filter(|dir| safe_path(dir)) else { continue };
        let bare = windows && (key == "NPM_CONFIG_PREFIX" || key == "npm_config_prefix");
        folders.add(&if bare { dir.to_owned() } else { joined(dir, &["bin"]) }, "Package manager");
    }
    let home = context.home.as_str();
    let data = set(env, "XDG_DATA_HOME").map_or_else(|| joined(home, &[".local/share"]), str::to_owned);
    let under = |base: Option<&str>, fallback: String, sub: &[&str]| joined(base.unwrap_or(&fallback), sub);
    let bin = if windows { "" } else { "bin" };
    let sets = [
        if windows {
            versions(&set(env, "NVM_HOME").map_or_else(|| joined(home, &["AppData/Roaming/nvm"]), str::to_owned), "")
        } else {
            versions(&under(set(env, "NVM_DIR"), joined(home, &[".nvm"]), &["versions/node"]), bin)
        },
        versions(&under(set(env, "FNM_DIR"), joined(&data, &["fnm"]), &["node-versions"]), if windows { "installation" } else { "installation/bin" }),
        versions(&joined(home, &["Library/Application Support/fnm/node-versions"]), "installation/bin"),
        versions(&under(set(env, "ASDF_DATA_DIR"), joined(home, &[".asdf"]), &["installs/nodejs"]), "bin"),
        versions(&under(set(env, "MISE_DATA_DIR"), joined(&data, &["mise"]), &["installs/node"]), "bin"),
        versions(&under(set(env, "VOLTA_HOME"), joined(home, &[".volta"]), &["tools/image/node"]), bin),
    ];
    for dir in sets.iter().flatten() {
        folders.add(dir, "Node version manager");
    }
    if !windows && context.system_dirs.is_none() {
        for prefix in ["/opt/homebrew", "/usr/local", "/home/linuxbrew/.linuxbrew"] {
            folders.add(&joined(prefix, &["opt/node/bin"]), "Homebrew");
        }
    }
    let existing: Vec<String> = folders.list.iter().map(|(dir, _)| dir.clone()).filter(|dir| Path::new(dir).exists()).collect();
    for (dir, label) in prefixes(&existing, context, delimiter).await {
        folders.add(&dir, label);
    }
    Roots { folders: folders.list, login, delimiter }
}

/// The candidate files in the order they were found, each once.
#[derive(Default)]
struct Files {
    list: Vec<Entry>,
    at: HashMap<String, usize>,
}

impl Files {
    fn has(&self, file: &str) -> bool {
        self.at.contains_key(file)
    }

    fn add(&mut self, file: &str, source: Label, bundled: bool) {
        if !safe_path(file) {
            return;
        }
        if let Some(index) = self.at.get(file) {
            if bundled {
                self.list[*index].bundled = true;
                self.list[*index].source = source;
            }
            return;
        }
        // The link itself counts, even a broken one.
        if fs::symlink_metadata(file).is_ok() {
            self.at.insert(file.to_owned(), self.list.len());
            self.list.push(Entry { path: file.to_owned(), source, bundled });
        }
    }
}

/// The files that may be `command`, with the folders they were looked for in.
pub async fn provider_search(command: &str, context: &Context, fresh: bool) -> Search {
    let windows = context.platform == Platform::Windows;
    let found = roots(context, fresh).await;
    let mut files = Files::default();
    let folder_names: Vec<&str> = found.folders.iter().map(|(dir, _)| dir.as_str()).collect();
    let mut alias = false;
    let aliases = context.aliases.as_deref().unwrap_or(&found.login.aliases);
    for line in aliases.split('\n') {
        let Some(matched) = ALIAS_LINE.captures(line) else { continue };
        if &matched[1] != command {
            continue;
        }
        alias = true;
        let value = unquoted(&matched[2]);
        if ABSOLUTE_VALUE.is_match(value) {
            files.add(value, "Login alias", false);
        } else if NAME_VALUE.is_match(value) && !value.starts_with('.') {
            for dir in &folder_names {
                files.add(&joined(dir, &[value]), "Login alias", false);
            }
        }
    }
    for (dir, label) in &found.folders {
        let names = binary_names(command, context.platform);
        for bin in &names {
            files.add(&joined(dir, &[bin]), label, false);
        }
        if windows {
            files.add(&joined(dir, &[&format!("{command}.ps1")]), label, false);
        }
        // A partial npm installation may still have its package but no link. Don't overwrite it.
        let Some(package) = context.npm_package.as_deref() else { continue };
        let package_dir = if windows {
            Some(joined(dir, &["node_modules", package]))
        } else if dir.ends_with("/bin") || dir.ends_with("\\bin") {
            Path::new(dir).parent().map(|parent| joined(&parent.to_string_lossy(), &["lib", "node_modules", package]))
        } else {
            None
        };
        let Some(package_dir) = package_dir else { continue };
        let linked = names.iter().any(|bin| files.has(&joined(dir, &[bin]))) || files.has(&joined(dir, &[&format!("{command}.ps1")]));
        if Path::new(&package_dir).join("package.json").exists() && !linked {
            files.add(&package_dir, "npm (missing command)", false);
        }
    }
    for dir in app_folders(command, context.platform, &context.home, &context.env, context.system_dirs.as_deref()) {
        for bin in binary_names(command, context.platform) {
            files.add(&joined(&dir, &[&bin]), "App bundle", true);
        }
    }
    if command == "claude" {
        for file in versions(&joined(&context.home, &[".local/share/claude/versions"]), "") {
            files.add(&file, "Standalone", false);
        }
    }
    Search {
        files: files.list,
        folders: found.folders.into_iter().map(|(dir, _)| dir).collect(),
        login_path: found.login.path,
        delimiter: found.delimiter,
        alias,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn natural_order_counts_numbers_as_numbers() {
        let mut names = vec!["v9.1.0", "v10.0.0", "v2.0.0", "v10.0.10", "v10.0.9"];
        names.sort_by(|a, b| natural(b, a));
        assert_eq!(names, ["v10.0.10", "v10.0.9", "v10.0.0", "v9.1.0", "v2.0.0"]);
    }

    #[test]
    fn quotes_come_off_only_when_they_match() {
        assert_eq!(unquoted("'/a/b'"), "/a/b");
        assert_eq!(unquoted("\"x\""), "x");
        assert_eq!(unquoted("'x\""), "'x\"");
        assert_eq!(unquoted("'"), "'");
    }

    #[test]
    fn a_probe_gets_only_what_it_needs() {
        let env: Env =
            [("OPENAI_API_KEY", "k"), ("TMPDIR", "/t"), ("LANG", ""), ("PATH", "/x")].into_iter().map(|(k, v)| (k.to_owned(), v.to_owned())).collect();
        let clean = probe_env(&env, "/home/a", "/p");
        assert_eq!(clean.get("PATH").map(String::as_str), Some("/p"));
        assert_eq!(clean.get("TMPDIR").map(String::as_str), Some("/t"));
        assert!(!clean.contains_key("OPENAI_API_KEY") && !clean.contains_key("LANG"));
        assert_eq!(clean.get("DISABLE_AUTOUPDATER").map(String::as_str), Some("1"));
    }

    #[test]
    fn safe_paths_are_absolute_and_plain() {
        assert!(safe_path("/a/b"));
        assert!(!safe_path("a/b") && !safe_path("/a\nb") && !safe_path(&format!("/{}", "x".repeat(5000))));
    }

    #[test]
    fn versions_are_read_newest_first_and_capped() {
        let dir = tempfile::tempdir().unwrap();
        for name in ["v18.1.0", "v20.0.0", "v9.0.0", "latest", "notes"] {
            fs::create_dir(dir.path().join(name)).unwrap();
        }
        let found = versions(&dir.path().to_string_lossy(), "bin");
        let names: Vec<_> = found.iter().map(|path| Path::new(path).parent().unwrap().file_name().unwrap().to_string_lossy().into_owned()).collect();
        assert_eq!(names, ["v20.0.0", "v18.1.0", "v9.0.0"]);
        let plain = versions(&dir.path().to_string_lossy(), "");
        assert!(plain[0].ends_with("v20.0.0"));
    }
}
