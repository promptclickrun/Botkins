//! The person's own environment, for the tools Botkins starts on their behalf.
//!
//! A host started at login (launchd, systemd) gets a short system `PATH`, so a tool installed with
//! a version manager is only found by asking the person's login shell, once, and by looking in the
//! usual folders. Nothing here reads a profile's secrets: only `PATH` is taken from the shell.

use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};

use tokio::{process::Command, sync::OnceCell};

static LOGIN_PATH: OnceCell<String> = OnceCell::const_new();

#[cfg(unix)]
const MARK: &str = "__BOTKINS_PATH__";

/// The `PATH` of the person's login shell, or `""` when it can't be read in four seconds.
pub async fn login_shell_path() -> &'static str {
    LOGIN_PATH.get_or_init(read_login_shell_path).await
}

#[cfg(windows)]
async fn read_login_shell_path() -> String {
    let (shell, args) = bk_base::os::saved_path_command();
    let mut command = Command::new(shell);
    command.args(args).stdin(Stdio::null()).stderr(Stdio::null()).kill_on_drop(true).creation_flags(0x0800_0000);
    match tokio::time::timeout(Duration::from_secs(4), command.output()).await {
        Ok(Ok(output)) if output.status.success() => String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        _ => String::new(),
    }
}

#[cfg(unix)]
async fn read_login_shell_path() -> String {
    let Some(shell) = std::env::var_os("SHELL").map(PathBuf::from).filter(|shell| shell.is_absolute()) else {
        return String::new();
    };
    let Some(home) = home_dir() else {
        return String::new();
    };
    let mut command = Command::new(&shell);
    command
        .arg("-ilc")
        .arg(format!("printf \"%s%s%s\" \"{MARK}\" \"$PATH\" \"{MARK}\""))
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
        _ => return String::new(),
    };
    let text = String::from_utf8_lossy(&output.stdout);
    text.split(MARK).nth(1).unwrap_or_default().trim().to_owned()
}

pub fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")).map(PathBuf::from).filter(|home| home.is_absolute())
}

/// Where command-line tools are usually installed, for a host that was not started from a shell.
#[cfg(windows)]
pub fn usual_folders(home: &Path) -> Vec<PathBuf> {
    let set = |name: &str, otherwise: PathBuf| std::env::var_os(name).filter(|value| !value.is_empty()).map_or(otherwise, PathBuf::from);
    let local = home.join("AppData").join("Local");
    vec![
        set("APPDATA", home.join("AppData").join("Roaming")).join("npm"),
        set("LOCALAPPDATA", local.clone()).join("Programs"),
        home.join(r"scoop\shims"),
        local.join(r"Microsoft\WinGet\Links"),
        local.join("pnpm"),
        set("ProgramFiles", PathBuf::from(r"C:\Program Files")).join("nodejs"),
        set("ProgramData", PathBuf::from(r"C:\ProgramData")).join(r"chocolatey\bin"),
        home.join(r".local\bin"),
        home.join(r".bun\bin"),
        home.join(r".volta\bin"),
        local.join(r"Volta\bin"),
        home.join(r".opencode\bin"),
    ]
}

/// Where command-line tools are usually installed, for a host that was not started from a shell.
#[cfg(unix)]
pub fn usual_folders(home: &Path) -> Vec<PathBuf> {
    let mut folders = vec![home.join(".local/bin"), home.join("bin")];
    folders.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/snap/bin", "/home/linuxbrew/.linuxbrew/bin"].map(PathBuf::from));
    folders.extend(
        [
            ".npm-global/bin",
            ".bun/bin",
            ".cargo/bin",
            ".volta/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".yarn/bin",
            ".opencode/bin",
            ".claude/local",
            ".codex/bin",
            ".kiro/bin",
            ".antigravity/bin",
            "Library/pnpm",
            ".local/share/pnpm",
        ]
        .map(|folder| home.join(folder)),
    );
    folders
}

/// The folders to look in for a tool: this process's `PATH`, the login shell's, then the usual places.
pub async fn search_path() -> String {
    let own = std::env::var("PATH").unwrap_or_default();
    let login = login_shell_path().await;
    let usual = home_dir().map(|home| usual_folders(&home)).unwrap_or_default();
    let separator = if cfg!(windows) { ';' } else { ':' };
    let mut seen = std::collections::HashSet::new();
    let mut parts: Vec<String> = Vec::new();
    for part in
        own.split(separator).chain(login.split(separator)).map(str::to_owned).chain(usual.into_iter().map(|folder| folder.to_string_lossy().into_owned()))
    {
        if Path::new(&part).is_absolute() && seen.insert(part.clone()) {
            parts.push(part);
        }
    }
    parts.join(&separator.to_string())
}

/// The first runnable `name` on the person's search path.
pub async fn find_binary(name: &str) -> Option<PathBuf> {
    let path = search_path().await;
    let separator = if cfg!(windows) { ';' } else { ':' };
    let names = if cfg!(windows) { [".exe", ".cmd", ".bat"].map(|extension| format!("{name}{extension}")).to_vec() } else { vec![name.to_owned()] };
    path.split(separator).flat_map(|folder| names.iter().map(move |name| Path::new(folder).join(name))).find(|file| runnable(file))
}

pub fn runnable(file: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(file) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// Whether a variable may reach a shell command or the engine: the search path, home, locale,
/// shell and system folders. No key or token in the host's environment passes.
pub fn shell_allowed(key: &str) -> bool {
    let key = key.to_ascii_lowercase();
    matches!(
        key.as_str(),
        "path"
            | "home"
            | "userprofile"
            | "systemroot"
            | "windir"
            | "comspec"
            | "pathext"
            | "appdata"
            | "localappdata"
            | "temp"
            | "tmp"
            | "tmpdir"
            | "lang"
            | "shell"
            | "xdg_config_home"
            | "xdg_data_home"
            | "xdg_state_home"
            | "xdg_cache_home"
            | "xdg_runtime_dir"
    ) || key.starts_with("lc_")
}

/// The person's environment as a shell command gets it: the allowlisted variables of this process,
/// with the full search path.
pub async fn shell_env() -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().filter(|(key, _)| shell_allowed(key)).collect();
    env.insert("PATH".into(), search_path().await);
    // Where the `botkins` command of a bot's shell finds this host.
    if let Some(socket) = std::env::var("BOTKINS_SOCKET").ok().filter(|socket| !socket.is_empty()) {
        env.insert("BOTKINS_SOCKET".into(), socket);
    }
    env
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_allowlist_passes() {
        for key in ["PATH", "HOME", "LANG", "LC_ALL", "SHELL", "TMPDIR", "XDG_CONFIG_HOME"] {
            assert!(shell_allowed(key), "{key}");
        }
        for key in ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GITHUB_TOKEN", "BOTKINS_BOOT", "OPENCODE_CONFIG", "AWS_SECRET_ACCESS_KEY", "XDG_SESSION_ID"] {
            assert!(!shell_allowed(key), "{key}");
        }
    }

    #[test]
    fn usual_folders_are_absolute_under_an_absolute_home() {
        let home = if cfg!(windows) { r"C:\Users\person" } else { "/home/person" };
        assert!(usual_folders(Path::new(home)).iter().all(|folder| folder.is_absolute()));
    }

    /// A bot's shell looks where the JavaScript host's did (`usualFolders` in desktop/providers/cli.mjs), in its order.
    #[cfg(unix)]
    #[test]
    fn usual_folders_are_the_javascript_hosts() {
        let home = Path::new("/home/person");
        let theirs = [
            ".local/bin",
            "bin",
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/snap/bin",
            "/home/linuxbrew/.linuxbrew/bin",
            ".npm-global/bin",
            ".bun/bin",
            ".cargo/bin",
            ".volta/bin",
            ".asdf/shims",
            ".local/share/mise/shims",
            ".yarn/bin",
            ".opencode/bin",
            ".claude/local",
            ".codex/bin",
            ".kiro/bin",
            ".antigravity/bin",
            "Library/pnpm",
            ".local/share/pnpm",
        ];
        assert_eq!(usual_folders(home), theirs.map(|folder| home.join(folder)));
    }
}
