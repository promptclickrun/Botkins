//! How a program is started (`cliLaunch`, `npmShim`, `runnable`, `versionOf` in providers/cli.mjs).
//!
//! Windows starts a `.cmd`, `.bat` or `.ps1` shim through Node or `cmd.exe`, never by evaluating batch text.
//! Other systems start the file itself.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::LazyLock,
};

use regex::Regex;

use crate::command::Env;

/// A program and its arguments as they are started.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Command {
    pub file: String,
    pub args: Vec<String>,
    /// Windows: the arguments are one string that is passed as it is (for `cmd.exe`).
    pub verbatim: bool,
}

static SHIM_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)\.(?:cmd|bat|ps1)\z").expect("a fixed pattern"));
static SHIM_TARGET: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)(?:%~dp0|%dp0%|\$basedir)[\\/]?(node_modules[\\/](?:@[\w.-]+[\\/])?[\w.-]+[\\/][\w./\\-]+\.[cm]?js)\b").expect("a fixed pattern")
});
static POWERSHELL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i-u)\.ps1\z").expect("a fixed pattern"));
static UNSAFE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#"[\r\n"%&|<>^!]"#).expect("a fixed pattern"));

/// Whether `file` is a regular file the person may run. On Windows being a file is enough.
pub fn runnable(file: &Path, windows: bool) -> bool {
    let Ok(meta) = fs::metadata(file) else { return false };
    if !meta.is_file() {
        return false;
    }
    if windows {
        return true;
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

/// npm's Windows shims target a script beside the shim. Never evaluate batch text as a command.
pub fn npm_shim(file: &str, windows_file_check: bool) -> Option<PathBuf> {
    let path = Path::new(file);
    if !SHIM_NAME.is_match(file) || !runnable(path, windows_file_check) || fs::metadata(path).ok()?.len() > 32768 {
        return None;
    }
    let text = String::from_utf8_lossy(&fs::read(path).ok()?).into_owned();
    let entry = SHIM_TARGET.captures(&text)?.get(1)?.as_str().to_owned();
    let parts: Vec<&str> = entry.split(['/', '\\']).collect();
    if parts.contains(&"..") {
        return None;
    }
    let mut target = path.parent().map(Path::to_path_buf).unwrap_or_default();
    target.extend(parts);
    Some(target)
}

/// What to start for `file` and `args`, on Windows (`windows`) or elsewhere. `system_root` is `%SystemRoot%`.
pub fn cli_launch(file: &str, args: &[String], env: &Env, windows: bool, system_root: Option<&str>) -> Result<Command, String> {
    if !windows || !SHIM_NAME.is_match(file) {
        return Ok(Command { file: file.to_owned(), args: args.to_vec(), verbatim: false });
    }
    if let Some(target) = npm_shim(file, true) {
        let path = env.get("PATH").or_else(|| env.get("Path")).map_or("", String::as_str);
        let own = Path::new(file).parent().map(|dir| dir.to_string_lossy().into_owned());
        let node = own
            .into_iter()
            .chain(path.split(';').map(str::to_owned))
            .filter(|dir| Path::new(dir).is_absolute())
            .map(|dir| Path::new(&dir).join("node.exe"))
            .find(|node| runnable(node, true));
        let Some(node) = node else { return Err("This command needs Node.js. Install Node.js and rescan.".to_owned()) };
        let mut all = vec![target.to_string_lossy().into_owned()];
        all.extend(args.iter().cloned());
        return Ok(Command { file: node.to_string_lossy().into_owned(), args: all, verbatim: false });
    }
    // cmd.exe treats metacharacters as syntax even in some quoted strings. Don't interpolate them.
    if POWERSHELL.is_match(file) || std::iter::once(file).chain(args.iter().map(String::as_str)).any(|value| UNSAFE.is_match(value)) {
        return Err("Choose the program's executable instead of this Windows script.".to_owned());
    }
    let root = system_root.filter(|root| !root.is_empty()).unwrap_or("C:\\Windows");
    let joined = std::iter::once(file).chain(args.iter().map(String::as_str)).map(|value| format!("\"{value}\"")).collect::<Vec<_>>().join(" ");
    Ok(Command {
        file: format!("{}\\System32\\cmd.exe", root.trim_end_matches(['/', '\\'])),
        args: vec!["/d".to_owned(), "/s".to_owned(), "/c".to_owned(), format!("\"{joined}\"")],
        verbatim: true,
    })
}

static VERSION: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[0-9]+\.[0-9]+\.[0-9]+(?:[-+][0-9A-Za-z_.]+)?").expect("a fixed pattern"));

/// "1.2.3" out of a version line such as "2.1.325 (Claude Code)"; empty when there is none.
pub fn version_of(text: &str) -> String {
    VERSION.find(text).map_or_else(String::new, |found| found.as_str().to_owned())
}

/// Whether the host runs Windows.
pub const WINDOWS: bool = cfg!(windows);

#[cfg(test)]
mod tests {
    use super::*;

    fn env(pairs: &[(&str, &str)]) -> Env {
        pairs.iter().map(|(key, value)| ((*key).to_owned(), (*value).to_owned())).collect()
    }

    #[test]
    fn other_systems_start_the_file_itself() {
        let command = cli_launch("/bin/claude", &["-p".to_owned()], &Env::new(), false, None).unwrap();
        assert_eq!(command, Command { file: "/bin/claude".to_owned(), args: vec!["-p".to_owned()], verbatim: false });
        let shim = cli_launch("C:\\a\\claude.cmd", &[], &Env::new(), false, None).unwrap();
        assert_eq!(shim.file, "C:\\a\\claude.cmd");
        let exe = cli_launch("C:\\a\\claude.exe", &["x".to_owned()], &Env::new(), true, None).unwrap();
        assert_eq!(exe.file, "C:\\a\\claude.exe");
    }

    #[test]
    fn a_windows_script_goes_through_cmd_with_its_arguments_quoted() {
        let folder = tempfile::tempdir().unwrap();
        let shim = folder.path().join("tool.cmd");
        fs::write(&shim, "@echo off\r\nstart").unwrap();
        let command = cli_launch(shim.to_str().unwrap(), &["a b".to_owned()], &Env::new(), true, Some("D:\\Win")).unwrap();
        assert_eq!(command.file, "D:\\Win\\System32\\cmd.exe");
        assert_eq!(command.args[..3], ["/d", "/s", "/c"]);
        assert_eq!(command.args[3], format!("\"\"{}\" \"a b\"\"", shim.display()));
        assert!(command.verbatim);
        assert_eq!(cli_launch(shim.to_str().unwrap(), &[], &Env::new(), true, None).unwrap().file, "C:\\Windows\\System32\\cmd.exe");
    }

    #[test]
    fn a_windows_script_with_a_metacharacter_or_a_powershell_script_is_refused() {
        let folder = tempfile::tempdir().unwrap();
        let shim = folder.path().join("tool.cmd");
        fs::write(&shim, "start").unwrap();
        let refused = "Choose the program's executable instead of this Windows script.";
        for value in ["a&b", "a\"b", "50%", "a|b", "a<b", "a>b", "a^b", "a!b", "a\nb", "a\rb"] {
            assert_eq!(cli_launch(shim.to_str().unwrap(), &[value.to_owned()], &Env::new(), true, None).unwrap_err(), refused, "{value:?}");
        }
        let power = folder.path().join("tool.ps1");
        fs::write(&power, "x").unwrap();
        assert_eq!(cli_launch(power.to_str().unwrap(), &[], &Env::new(), true, None).unwrap_err(), refused);
    }

    #[test]
    fn an_npm_shim_runs_its_script_with_node() {
        let folder = tempfile::tempdir().unwrap();
        let shim = folder.path().join("claude.cmd");
        fs::write(&shim, "@ECHO off\r\n\"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js\" %*").unwrap();
        let none = cli_launch(shim.to_str().unwrap(), &[], &Env::new(), true, None).unwrap_err();
        assert_eq!(none, "This command needs Node.js. Install Node.js and rescan.");
        fs::write(folder.path().join("node.exe"), "x").unwrap();
        let command = cli_launch(shim.to_str().unwrap(), &["-p".to_owned()], &Env::new(), true, None).unwrap();
        assert_eq!(command.file, folder.path().join("node.exe").to_string_lossy());
        assert_eq!(command.args[0], folder.path().join("node_modules").join("@anthropic-ai").join("claude-code").join("cli.js").to_string_lossy());
        assert_eq!(command.args[1], "-p");
        assert!(!command.verbatim);

        let elsewhere = tempfile::tempdir().unwrap();
        fs::write(elsewhere.path().join("node.exe"), "x").unwrap();
        fs::remove_file(folder.path().join("node.exe")).unwrap();
        let path = elsewhere.path().to_string_lossy().into_owned();
        let found = cli_launch(shim.to_str().unwrap(), &[], &env(&[("Path", &format!("relative;{path}"))]), true, None).unwrap();
        assert_eq!(found.file, elsewhere.path().join("node.exe").to_string_lossy());
    }

    #[test]
    fn an_npm_shim_never_climbs_out_of_its_folder() {
        let folder = tempfile::tempdir().unwrap();
        let shim = folder.path().join("claude.cmd");
        fs::write(&shim, "\"%~dp0\\node_modules\\a\\..\\x.js\"").unwrap();
        assert_eq!(npm_shim(shim.to_str().unwrap(), true), None);
        fs::write(&shim, "echo nothing").unwrap();
        assert_eq!(npm_shim(shim.to_str().unwrap(), true), None);
    }

    #[test]
    fn a_version_is_found_in_a_line() {
        assert_eq!(version_of("2.1.325 (Claude Code)"), "2.1.325");
        assert_eq!(version_of("codex-cli 1.2.3-beta.1+x"), "1.2.3-beta.1");
        assert_eq!(version_of("1.2.3+build_7 x"), "1.2.3+build_7");
        assert_eq!(version_of("v1.2"), "");
        assert_eq!(version_of(""), "");
    }

    #[cfg(unix)]
    #[test]
    fn only_an_executable_file_is_runnable() {
        use std::os::unix::fs::PermissionsExt;
        let folder = tempfile::tempdir().unwrap();
        let file = folder.path().join("x");
        fs::write(&file, "#!/bin/sh").unwrap();
        assert!(!runnable(&file, false));
        assert!(runnable(&file, true));
        fs::set_permissions(&file, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(runnable(&file, false));
        assert!(!runnable(folder.path(), false));
        assert!(!runnable(&folder.path().join("missing"), true));
    }
}
