//! Finding and running the command-line tools some plans are built on (`providers/cli.mjs`).
//!
//! The person may have installed a tool with a version manager, a package manager or an app, and a
//! host started at login sees only a short system `PATH`. So tools are looked for on the host's
//! own `PATH`, on the login shell's, and in the usual places. A tool that is not on any of them is
//! not "missing" until all of that was looked at.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use bk_base::js;
use regex::Regex;
use tokio::{io::AsyncWriteExt, process::Command, sync::Mutex};

/// A computer as the search sees it. A test gives its own home, variables and platform, so nothing
/// of the real computer is read.
#[derive(Clone, Debug)]
pub struct Machine {
    /// The environment variables the search reads.
    pub env: BTreeMap<String, String>,
    pub home: String,
    /// "darwin", "linux" or "win32".
    pub platform: String,
    /// The system folders in the list of usual ones; `None` for the real ones.
    pub system_dirs: Option<Vec<String>>,
    /// The login shell's `PATH` and aliases, when known. `None` reads the shell, for this computer's own variables only.
    pub login: Option<Login>,
}

/// What the person's login shell says.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Login {
    pub path: String,
    /// One `name=value` per line, simple names and absolute paths only.
    pub aliases: String,
}

impl Machine {
    /// This computer, as the host runs on it.
    pub fn current() -> Self {
        let platform = bk_core::platform().to_owned();
        let home = bk_rt_home().unwrap_or_default();
        Self { env: std::env::vars().collect(), home, platform, system_dirs: None, login: None }
    }

    /// Whether this is the host's own environment: only then is the login shell asked.
    pub fn is_current(&self) -> bool {
        self.login.is_none() && self.system_dirs.is_none() && self.platform == bk_core::platform()
    }

    pub fn windows(&self) -> bool {
        self.platform == "win32"
    }

    pub fn delimiter(&self) -> char {
        if self.windows() { ';' } else { ':' }
    }

    pub fn var(&self, name: &str) -> Option<&str> {
        self.env.get(name).map(String::as_str).filter(|value| !value.is_empty())
    }

    /// The `PATH` variable under either of its names.
    pub fn path_var(&self) -> &str {
        self.env.get("PATH").or_else(|| self.env.get("Path")).map_or("", String::as_str)
    }
}

fn bk_rt_home() -> Option<String> {
    std::env::var("HOME").ok().or_else(|| std::env::var("USERPROFILE").ok()).filter(|home| !home.is_empty())
}

/// `path.join` of Node: parts joined with `/`, `.` and `..` settled, repeated separators merged.
pub fn join(parts: &[&str]) -> String {
    let joined = parts.iter().filter(|part| !part.is_empty()).copied().collect::<Vec<_>>().join("/");
    if joined.is_empty() {
        return ".".into();
    }
    normalize(&joined)
}

/// `path.normalize` of Node, for `/` paths.
pub fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let trailing = path.ends_with('/');
    let mut kept: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if kept.last().is_some_and(|last| *last != "..") {
                    kept.pop();
                } else if !absolute {
                    kept.push("..");
                }
            }
            other => kept.push(other),
        }
    }
    let mut out = kept.join("/");
    if out.is_empty() && !absolute {
        out = ".".into();
    }
    if trailing && !out.is_empty() && out != "/" {
        out.push('/');
    }
    if absolute { format!("/{out}") } else { out }
}

/// `path.dirname` of Node, for `/` paths: everything before the last separator that follows a name.
pub fn dirname(path: &str) -> String {
    let bytes = path.as_bytes();
    if bytes.is_empty() {
        return ".".into();
    }
    let rooted = bytes[0] == b'/';
    let mut end = None;
    let mut only_slashes = true;
    for at in (1..bytes.len()).rev() {
        if bytes[at] == b'/' {
            if !only_slashes {
                end = Some(at);
                break;
            }
        } else {
            only_slashes = false;
        }
    }
    match end {
        None if rooted => "/".into(),
        None => ".".into(),
        Some(1) if rooted => "//".into(),
        Some(at) => path[..at].to_owned(),
    }
}

/// `path.isAbsolute` (the POSIX kind; a Windows drive path counts too, as the JavaScript host accepts them).
pub fn is_absolute(path: &str) -> bool {
    path.starts_with('/')
}

/// Where command-line tools are usually installed, for an app that was not started from a shell.
pub fn usual_folders(home: &str, env: &BTreeMap<String, String>, platform: &str, system_dirs: Option<&[String]>) -> Vec<String> {
    let var = |name: &str| env.get(name).map(String::as_str).filter(|value| !value.is_empty());
    if platform == "win32" {
        let app_data = var("APPDATA").map_or_else(|| join(&[home, "AppData", "Roaming"]), str::to_owned);
        let local = var("LOCALAPPDATA").map_or_else(|| join(&[home, "AppData", "Local"]), str::to_owned);
        let mut folders = vec![
            join(&[&app_data, "npm"]),
            join(&[&local, "Programs"]),
            join(&[home, "scoop", "shims"]),
            join(&[home, "AppData", "Local", "Microsoft", "WinGet", "Links"]),
            join(&[home, "AppData", "Local", "pnpm"]),
        ];
        match system_dirs {
            Some(dirs) => folders.extend(dirs.iter().cloned()),
            None => {
                folders.push(join(&[var("ProgramFiles").unwrap_or("C:\\Program Files"), "nodejs"]));
                folders.push(join(&[var("ProgramData").unwrap_or("C:\\ProgramData"), "chocolatey", "bin"]));
            }
        }
        for rest in [&[".local", "bin"][..], &[".bun", "bin"], &[".volta", "bin"], &["AppData", "Local", "Volta", "bin"], &[".opencode", "bin"]] {
            let mut parts = vec![home];
            parts.extend(rest);
            folders.push(join(&parts));
        }
        return folders;
    }
    let mut folders = vec![join(&[home, ".local", "bin"]), join(&[home, "bin"])];
    match system_dirs {
        Some(dirs) => folders.extend(dirs.iter().cloned()),
        None => folders.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"].map(str::to_owned)),
    }
    for rest in [
        &[".npm-global", "bin"][..],
        &[".bun", "bin"],
        &[".cargo", "bin"],
        &[".volta", "bin"],
        &[".asdf", "shims"],
        &[".local", "share", "mise", "shims"],
        &[".yarn", "bin"],
        &[".opencode", "bin"],
        &[".claude", "local"],
        &[".codex", "bin"],
        &[".kiro", "bin"],
        &[".antigravity", "bin"],
        &["Library", "pnpm"],
        &[".local", "share", "pnpm"],
    ] {
        let mut parts = vec![home];
        parts.extend(rest);
        folders.push(join(&parts));
    }
    folders
}

static LOGIN: Mutex<Option<Login>> = Mutex::const_new(None);
const MARK: &str = "__BOTKINS_PATH__";

/// The `PATH` and aliases of the person's login shell. An app opened from the Dock or Finder starts
/// with a short system `PATH`, so tools installed with a version manager are only found this way.
/// The answer is kept; `refresh` asks again.
pub async fn login_shell(refresh: bool) -> Login {
    let mut kept = LOGIN.lock().await;
    if !refresh && let Some(login) = kept.as_ref() {
        return login.clone();
    }
    let login = read_login_shell().await;
    *kept = Some(login.clone());
    login
}

#[cfg(windows)]
async fn read_login_shell() -> Login {
    let (shell, args) = bk_base::os::saved_path_command();
    let mut command = Command::new(shell);
    command.args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).creation_flags(0x0800_0000);
    match tokio::time::timeout(Duration::from_secs(4), command.output()).await {
        Ok(Ok(output)) if output.status.success() => Login { path: String::from_utf8_lossy(&output.stdout).trim().to_owned(), ..Login::default() },
        _ => Login::default(),
    }
}

#[cfg(unix)]
async fn read_login_shell() -> Login {
    let home = bk_rt_home().unwrap_or_default();
    let shell = std::env::var("SHELL").ok().filter(|shell| is_absolute(shell));
    let Some(shell) = shell else { return Login::default() };
    let mut command = Command::new(&shell);
    command
        .arg("-ilc")
        .arg(format!("printf \"%s%s%s\" \"{MARK}\" \"$PATH\" \"{MARK}\"; alias"))
        .current_dir(&home)
        .env_clear()
        .env("HOME", &home)
        .env("SHELL", &shell)
        .env("TERM", "dumb")
        .env("PATH", "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    for key in ["USER", "LOGNAME"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }
    let output = match tokio::time::timeout(Duration::from_secs(4), command.output()).await {
        Ok(Ok(output)) => output,
        _ => return Login::default(),
    };
    parse_login(&String::from_utf8_lossy(&output.stdout))
}

/// What a login shell printed: its `PATH` between two marks, then its aliases.
pub fn parse_login(output: &str) -> Login {
    let mut parts = output.split(MARK);
    let _ = parts.next();
    let path = parts.next().unwrap_or("").to_owned();
    let aliases = parts.next().unwrap_or("");
    let line = Regex::new(r"^(?:alias )?([0-9A-Za-z_.-]+)=(.*)$").expect("a fixed pattern");
    let simple = Regex::new(r"^(?:[0-9A-Za-z_.-]+|/[0-9A-Za-z_ .+/@-]+)$").expect("a fixed pattern");
    let mut commands = Vec::new();
    for text in aliases.split('\n') {
        let Some(found) = line.captures(text) else { continue };
        // Keep simple command names or absolute paths only. A compound alias is a conflict,
        // never shell text to evaluate or retain as part of a candidate.
        let value = unquote(&found[2]);
        let kept = if simple.is_match(&value) { value } else { String::new() };
        commands.push(format!("{}={}", &found[1], kept));
    }
    Login { path, aliases: commands.join("\n") }
}

/// `value.replace(/^(['"])(.*)\1$/, "$2")`.
pub fn unquote(value: &str) -> String {
    let chars: Vec<char> = value.chars().collect();
    if chars.len() >= 2 && (chars[0] == '\'' || chars[0] == '"') && chars[chars.len() - 1] == chars[0] {
        return chars[1..chars.len() - 1].iter().collect();
    }
    value.to_owned()
}

/// The login shell of a machine: the one given, or this computer's own.
pub async fn login_of(machine: &Machine, refresh: bool) -> Login {
    match &machine.login {
        Some(login) => login.clone(),
        None if machine.is_current() => login_shell(refresh).await,
        None => Login::default(),
    }
}

/// The folders to look in for a tool: the app's own `PATH`, the login shell's, then the usual places.
pub async fn search_path(machine: &Machine) -> String {
    let login = login_of(machine, false).await;
    let usual = usual_folders(&machine.home, &machine.env, &machine.platform, machine.system_dirs.as_deref());
    let mut seen = std::collections::HashSet::new();
    let mut parts = Vec::new();
    let own = machine.path_var().to_owned();
    for part in own.split(machine.delimiter()).map(str::to_owned).chain(login.path.split(machine.delimiter()).map(str::to_owned)).chain(usual) {
        if is_absolute(&part) && seen.insert(part.clone()) {
            parts.push(part);
        }
    }
    parts.join(&machine.delimiter().to_string())
}

/// Whether `file` is a file that can be run.
pub fn runnable(file: &str, platform: &str) -> bool {
    let Ok(meta) = std::fs::metadata(file) else { return false };
    if !meta.is_file() {
        return false;
    }
    if platform == "win32" {
        return true;
    }
    executable(&meta)
}

#[cfg(unix)]
fn executable(meta: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::PermissionsExt;
    // `access(X_OK)` also answers for a file the person owns without the execute bit for others.
    meta.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
fn executable(_meta: &std::fs::Metadata) -> bool {
    true
}

/// The file names a tool goes by on this platform.
pub fn binary_names(name: &str, platform: &str) -> Vec<String> {
    if platform == "win32" { vec![format!("{name}.exe"), format!("{name}.cmd"), format!("{name}.bat")] } else { vec![name.to_owned()] }
}

/// How `find_binary` looks.
#[derive(Clone, Debug, Default)]
pub struct Find<'a> {
    /// The person's own choice: used when it can run, and nothing else is looked at.
    pub override_path: Option<&'a str>,
    /// Folders to look in, instead of the search path.
    pub folders: Option<&'a [String]>,
}

/// The first runnable `name`.
pub async fn find_binary(name: &str, machine: &Machine, options: &Find<'_>) -> Option<String> {
    if let Some(chosen) = options.override_path.filter(|path| !path.is_empty()) {
        return runnable(chosen, &machine.platform).then(|| chosen.to_owned());
    }
    let folders: Vec<String> = match options.folders {
        Some(folders) => folders.to_vec(),
        None => search_path(machine).await.split(machine.delimiter()).map(str::to_owned).collect(),
    };
    for folder in &folders {
        for candidate in binary_names(name, &machine.platform) {
            let file = join(&[folder, &candidate]);
            if runnable(&file, &machine.platform) {
                return Some(file);
            }
        }
    }
    None
}

/// What starting a tool takes: the program and its arguments.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Launch {
    pub file: String,
    pub args: Vec<String>,
    /// The arguments are one verbatim command line (`cmd.exe /s /c "…"`).
    pub verbatim: bool,
}

/// npm's Windows shims target a script beside the shim. Batch text is never evaluated as a command.
pub fn npm_shim(file: &str) -> Option<String> {
    let lower = file.to_ascii_lowercase();
    if !(lower.ends_with(".cmd") || lower.ends_with(".bat") || lower.ends_with(".ps1"))
        || !runnable(file, "win32")
        || std::fs::metadata(file).ok()?.len() > 32768
    {
        return None;
    }
    let text = std::fs::read_to_string(file).ok()?;
    let pattern =
        Regex::new(r"(?i)(?:%~dp0|%dp0%|\$basedir)[\\/]?(node_modules[\\/](?:@[0-9A-Za-z_.-]+[\\/])?[0-9A-Za-z_.-]+[\\/][0-9A-Za-z_./\\-]+\.[cm]?js)(?-u:\b)")
            .expect("a fixed pattern");
    let entry = pattern.captures(&text)?.get(1)?.as_str().to_owned();
    let parts: Vec<&str> = entry.split(['/', '\\']).collect();
    if parts.contains(&"..") {
        return None;
    }
    let mut joined = vec![dirname(file)];
    joined.extend(parts.iter().map(|part| (*part).to_owned()));
    Some(join(&joined.iter().map(String::as_str).collect::<Vec<_>>()))
}

/// How to start `file` with these arguments. A Windows script is run through its `node` or `cmd.exe`.
pub fn cli_launch(file: &str, args: &[String], env: &BTreeMap<String, String>, platform: &str) -> Result<Launch, String> {
    let script = {
        let lower = file.to_ascii_lowercase();
        lower.ends_with(".cmd") || lower.ends_with(".bat") || lower.ends_with(".ps1")
    };
    if platform != "win32" || !script {
        return Ok(Launch { file: file.to_owned(), args: args.to_vec(), verbatim: false });
    }
    if let Some(target) = npm_shim(file) {
        let path = env.get("PATH").or_else(|| env.get("Path")).cloned().unwrap_or_default();
        let node = std::iter::once(dirname(file))
            .chain(path.split(';').map(str::to_owned))
            .filter(|dir| is_absolute(dir))
            .map(|dir| join(&[&dir, "node.exe"]))
            .find(|path| runnable(path, platform));
        let Some(node) = node else { return Err("This command needs Node.js. Install Node.js and rescan.".into()) };
        let mut launched = vec![target];
        launched.extend(args.iter().cloned());
        return Ok(Launch { file: node, args: launched, verbatim: false });
    }
    // cmd.exe treats metacharacters as syntax even in some quoted strings. Don't interpolate them.
    let risky = Regex::new("[\\r\\n\"%&|<>^!]").expect("a fixed pattern");
    if file.to_ascii_lowercase().ends_with(".ps1") || std::iter::once(file).chain(args.iter().map(String::as_str)).any(|value| risky.is_match(value)) {
        return Err("Choose the program's executable instead of this Windows script.".into());
    }
    let root = env.get("SystemRoot").filter(|root| !root.is_empty()).map_or("C:\\Windows", String::as_str);
    let quoted: Vec<String> = std::iter::once(file).chain(args.iter().map(String::as_str)).map(|value| format!("\"{value}\"")).collect();
    Ok(Launch {
        file: join(&[root, "System32", "cmd.exe"]),
        args: vec!["/d".into(), "/s".into(), "/c".into(), format!("\"{}\"", quoted.join(" "))],
        verbatim: true,
    })
}

/// The command of a launch. A `cmd.exe` line is passed as it stands: the standard library would quote it again.
pub fn launched(launch: &Launch) -> Command {
    let mut command = Command::new(&launch.file);
    #[cfg(windows)]
    if launch.verbatim {
        for arg in &launch.args {
            command.raw_arg(arg);
        }
        return command;
    }
    command.args(&launch.args);
    command
}

/// The environment a tool runs in: the search environment, with the full search path, minus what would confuse a child.
pub async fn cli_env(machine: &Machine, extra: &[(&str, Option<&str>)]) -> BTreeMap<String, String> {
    let mut env = machine.env.clone();
    env.insert("PATH".into(), search_path(machine).await);
    for (key, value) in extra {
        match value {
            Some(value) => {
                env.insert((*key).to_owned(), (*value).to_owned());
            }
            None => {
                env.remove(*key);
            }
        }
    }
    if machine.windows() {
        env.remove("Path");
    }
    // An Electron app started by the child would otherwise run as plain Node and exit.
    env.remove("ELECTRON_RUN_AS_NODE");
    // Never leak the host keystore configuration to spawned harness or tool child processes.
    env.remove("BOTKINS_KEY_FILE");
    env.remove("BOTKINS_KEY_SOURCE");
    env
}

/// What a tool did to the end.
#[derive(Clone, Debug, Default)]
pub struct Ran {
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// Why a tool did not run to the end.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunError {
    /// "ETIMEDOUT", "ENOENT", "EACCES" or another system code.
    pub code: String,
    pub message: String,
}

impl RunError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_owned(), message: message.into() }
    }
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// How a tool is run.
#[derive(Clone, Debug)]
pub struct RunOptions {
    pub timeout: Duration,
    pub env: Option<BTreeMap<String, String>>,
    pub cwd: Option<String>,
    /// Written to the tool's standard input, which is then closed. A key goes here, never in an argument.
    pub input: Option<String>,
    pub platform: String,
}

impl Default for RunOptions {
    fn default() -> Self {
        Self { timeout: Duration::from_secs(20), env: None, cwd: None, input: None, platform: bk_core::platform().to_owned() }
    }
}

const STDOUT_KEPT: usize = 2_000_000;
const STDERR_KEPT: usize = 200_000;

/// Runs a tool to the end. Fails when it can't start or runs too long.
pub async fn run(file: &str, args: &[String], options: &RunOptions) -> Result<Ran, RunError> {
    let env = options.env.clone().unwrap_or_default();
    let launch = cli_launch(file, args, &env, &options.platform).map_err(|message| RunError::new("EINVAL", message))?;
    let mut command = launched(&launch);
    command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    if options.env.is_some() {
        command.env_clear().envs(&env);
        bk_base::os::complete_environment(command.as_std_mut());
    }
    if let Some(cwd) = &options.cwd {
        command.current_dir(cwd);
    }
    let mut child = command.spawn().map_err(|error| RunError::new(&code_of(&error), error.to_string()))?;
    if let Some(mut stdin) = child.stdin.take() {
        let input = options.input.clone().unwrap_or_default();
        tokio::spawn(async move {
            let _ = stdin.write_all(input.as_bytes()).await;
            let _ = stdin.shutdown().await;
        });
    }
    match tokio::time::timeout(options.timeout, child.wait_with_output()).await {
        Ok(Ok(output)) => Ok(Ran { code: output.status.code(), stdout: tail(&output.stdout, STDOUT_KEPT), stderr: tail(&output.stderr, STDERR_KEPT) }),
        Ok(Err(error)) => Err(RunError::new(&code_of(&error), error.to_string())),
        Err(_) => Err(RunError::new("ETIMEDOUT", format!("{file} took too long to answer."))),
    }
}

/// The last `limit` characters, as `(a + b).slice(-limit)` keeps them.
fn tail(bytes: &[u8], limit: usize) -> String {
    let text = String::from_utf8_lossy(bytes);
    js::tail(&text, limit).to_owned()
}

fn code_of(error: &std::io::Error) -> String {
    match error.kind() {
        std::io::ErrorKind::NotFound => "ENOENT",
        std::io::ErrorKind::PermissionDenied => "EACCES",
        _ => "EIO",
    }
    .to_owned()
}

/// "1.2.3" out of a version line such as "codex-cli 1.2.3" or "2.1.325 (Claude Code)".
pub fn version_of(text: &str) -> String {
    let pattern = Regex::new(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z_.]+)?").expect("a fixed pattern");
    pattern.find(text).map_or_else(String::new, |found| found.as_str().to_owned())
}

/// A file as a program path.
pub fn path_of(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

/// A path as the file system takes it.
pub fn buf(path: &str) -> PathBuf {
    PathBuf::from(path)
}
